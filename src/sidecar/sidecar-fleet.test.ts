import { describe, it, expect } from 'vitest';
import { SIDECAR_FORMAT } from './sidecar';
import type { SidecarMeta } from './sidecar-meta';
import {
    resolveFleetRole,
    mayFullReindex,
    mayEmbedCatchUp,
    mayReapPeerSidecars,
    mayWriteSidecar,
    mayCompactOwnSidecar,
    shouldWaitForProducer,
    sidecarWaitCopy,
    matchingPeers,
    stalePeers,
} from './sidecar-fleet';

const EXPECT = { modelId: 'gemma', revision: 'abc', chunkerVersion: 10, dim: 768 };

function meta(over: Partial<SidecarMeta> & { deviceId: string }): SidecarMeta {
    return {
        format: SIDECAR_FORMAT,
        modelId: EXPECT.modelId,
        revision: EXPECT.revision,
        chunkerVersion: EXPECT.chunkerVersion,
        dim: EXPECT.dim,
        lastFullReindex: null,
        ...over,
    };
}

describe('resolveFleetRole', () => {
    it('honors an explicit producer or consumer setting', () => {
        expect(resolveFleetRole({
            roleSetting: 'producer', isMobile: true, ownMeta: null, peers: [], expect: EXPECT, localFileCount: 0,
        })).toBe('producer');
        expect(resolveFleetRole({
            roleSetting: 'consumer', isMobile: false, ownMeta: null, peers: [], expect: EXPECT, localFileCount: 0,
        })).toBe('consumer');
    });

    it('auto: mobile is always a consumer', () => {
        expect(resolveFleetRole({
            roleSetting: 'auto', isMobile: true, ownMeta: null, peers: [], expect: EXPECT, localFileCount: 0,
        })).toBe('consumer');
    });

    it('auto: empty desktop with no peers is a first-install producer', () => {
        expect(resolveFleetRole({
            roleSetting: 'auto', isMobile: false, ownMeta: null, peers: [], expect: EXPECT, localFileCount: 0,
        })).toBe('producer');
    });

    it('auto: a local stub with no peer files on disk is a consumer (sidecar never arrived)', () => {
        expect(resolveFleetRole({
            roleSetting: 'auto', isMobile: false, ownMeta: null, peers: [], expect: EXPECT, localFileCount: 63,
        })).toBe('consumer');
    });

    it('auto: any peer files (even a stale model) keep a desktop as contributor, not lead', () => {
        const granite = meta({
            deviceId: 'desktop-win',
            modelId: 'granite',
            dim: 384,
            lastFullReindex: '2026-10-01T00:00:00Z',
        });
        expect(resolveFleetRole({
            roleSetting: 'auto',
            isMobile: false,
            ownMeta: null,
            peers: [{ deviceId: 'desktop-win', meta: granite }],
            expect: EXPECT,
            localFileCount: 63,
        })).toBe('contributor');
        expect(stalePeers([{ deviceId: 'desktop-win', meta: granite }], EXPECT)).toHaveLength(1);
        expect(matchingPeers([{ deviceId: 'desktop-win', meta: granite }], EXPECT)).toHaveLength(0);
    });

    it('auto: a desktop with a matching peer but an older full pass is a contributor', () => {
        const peer = meta({ deviceId: 'desktop-lead', lastFullReindex: '2026-10-14T00:00:00Z' });
        const own = meta({ deviceId: 'laptop', lastFullReindex: '2026-10-01T00:00:00Z' });
        expect(resolveFleetRole({
            roleSetting: 'auto',
            isMobile: false,
            ownMeta: own,
            peers: [{ deviceId: 'desktop-lead', meta: peer }],
            expect: EXPECT,
            localFileCount: 3000,
        })).toBe('contributor');
    });

    it('auto: a desktop whose full pass is newer than matching peers is the producer', () => {
        const peer = meta({ deviceId: 'desktop-old', lastFullReindex: '2026-10-01T00:00:00Z' });
        const own = meta({ deviceId: 'desktop-new', lastFullReindex: '2026-10-14T00:00:00Z' });
        expect(resolveFleetRole({
            roleSetting: 'auto',
            isMobile: false,
            ownMeta: own,
            peers: [{ deviceId: 'desktop-old', meta: peer }],
            expect: EXPECT,
            localFileCount: 3000,
        })).toBe('producer');
    });

    it('auto: lead desktop stays producer across a promptVersion bump when all peers are stale', () => {
        const expectV2 = { ...EXPECT, promptVersion: 2 };
        const peerOld = meta({ deviceId: 'laptop', lastFullReindex: '2026-10-01T00:00:00Z', promptVersion: 1 });
        const ownLead = meta({ deviceId: 'desktop-lead', lastFullReindex: '2026-10-14T00:00:00Z', promptVersion: 1 });
        // Lead desktop (newest full pass) stays producer so it can run Full Reindex to bootstrap v2.
        expect(resolveFleetRole({
            roleSetting: 'auto',
            isMobile: false,
            ownMeta: ownLead,
            peers: [{ deviceId: 'laptop', meta: peerOld }],
            expect: expectV2,
            localFileCount: 3000,
        })).toBe('producer');
        // Follower desktop (older full pass) stays contributor and waits for the lead.
        expect(resolveFleetRole({
            roleSetting: 'auto',
            isMobile: false,
            ownMeta: peerOld,
            peers: [{ deviceId: 'desktop-lead', meta: ownLead }],
            expect: expectV2,
            localFileCount: 3000,
        })).toBe('contributor');
    });
});

describe('consumer lock gates', () => {
    it('consumers must not full-reindex, reap, or GPU catch-up', () => {
        expect(mayFullReindex('consumer')).toBe(false);
        expect(mayReapPeerSidecars('consumer')).toBe(false);
        expect(mayEmbedCatchUp('consumer')).toBe(false);
        expect(mayFullReindex('producer')).toBe(true);
        expect(mayReapPeerSidecars('producer')).toBe(true);
        expect(mayEmbedCatchUp('producer')).toBe(true);
    });

    it('contributors may encode new notes but not full-reindex or reap peers', () => {
        expect(mayFullReindex('contributor')).toBe(false);
        expect(mayReapPeerSidecars('contributor')).toBe(false);
        expect(mayEmbedCatchUp('contributor')).toBe(true);
        expect(mayCompactOwnSidecar('contributor', false, true)).toBe(true);
    });

    it('skips sidecar writes while waiting or when a hidden window shares a peer', () => {
        expect(mayWriteSidecar('consumer', false, true, true)).toBe(false);
        expect(mayWriteSidecar('producer', true, true, false)).toBe(false);
        expect(mayWriteSidecar('producer', true, true, false, 'incremental')).toBe(false);
        expect(mayWriteSidecar('producer', true, true, false, 'full')).toBe(true);
        expect(mayWriteSidecar('producer', true, true, true, 'full')).toBe(false);
        expect(mayWriteSidecar('contributor', true, true, false, 'full')).toBe(false);
        expect(mayWriteSidecar('producer', false, true, false)).toBe(true);
        expect(mayWriteSidecar('consumer', false, true, false)).toBe(true);
    });

    it('consumers never compact; hidden producers with a peer skip compact', () => {
        expect(mayCompactOwnSidecar('consumer', false, true)).toBe(false);
        expect(mayCompactOwnSidecar('producer', true, true)).toBe(false);
        expect(mayCompactOwnSidecar('producer', false, true)).toBe(true);
    });
});

describe('shouldWaitForProducer', () => {
    it('waits on a consumer stub or empty index when no matching shards are ready', () => {
        expect(shouldWaitForProducer({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: false,
            localFileCount: 63, indexableNotes: 3000,
        })).toBe(true);
        expect(shouldWaitForProducer({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: false,
            localFileCount: 0, indexableNotes: 100,
        })).toBe(true);
    });

    it('waits when shards are dataless or still copying even if the local index is warm', () => {
        expect(shouldWaitForProducer({
            role: 'consumer', matchingReady: false, incomplete: true, dataless: false,
            localFileCount: 3000, indexableNotes: 3000,
        })).toBe(true);
        expect(shouldWaitForProducer({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: true,
            localFileCount: 3000, indexableNotes: 3000,
        })).toBe(true);
    });

    it('waits on a contributor until matching shards are ready', () => {
        expect(shouldWaitForProducer({
            role: 'contributor', matchingReady: false, incomplete: false, dataless: false,
            localFileCount: 0, indexableNotes: 100,
        })).toBe(true);
        expect(shouldWaitForProducer({
            role: 'contributor', matchingReady: true, incomplete: false, dataless: false,
            localFileCount: 0, indexableNotes: 100,
        })).toBe(false);
    });

    it('does not wait on a producer, a ready matching peer, or a warm consumer whose sidecar is briefly gone', () => {
        expect(shouldWaitForProducer({
            role: 'producer', matchingReady: false, incomplete: false, dataless: false,
            localFileCount: 0, indexableNotes: 100,
        })).toBe(false);
        expect(shouldWaitForProducer({
            role: 'consumer', matchingReady: true, incomplete: false, dataless: false,
            localFileCount: 0, indexableNotes: 100,
        })).toBe(false);
        expect(shouldWaitForProducer({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: false,
            localFileCount: 2900, indexableNotes: 3000,
        })).toBe(false);
    });
});

describe('sidecarWaitCopy', () => {
    it('names the wait without asking the consumer to reindex', () => {
        expect(sidecarWaitCopy({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: false,
            matchingProducers: 0, stalePeerCount: 0,
        })).toMatch(/not on this disk yet/);
        expect(sidecarWaitCopy({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: false,
            matchingProducers: 0, stalePeerCount: 1,
        })).toMatch(/will not re-embed or delete/);
        expect(sidecarWaitCopy({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: true,
            matchingProducers: 1, stalePeerCount: 0,
        })).toMatch(/placeholders/);
        expect(sidecarWaitCopy({
            role: 'producer', matchingReady: false, incomplete: false, dataless: false,
            matchingProducers: 0, stalePeerCount: 0,
        })).toMatch(/lead index/);
        expect(sidecarWaitCopy({
            role: 'contributor', matchingReady: true, incomplete: false, dataless: false,
            matchingProducers: 1, stalePeerCount: 0,
        })).toMatch(/adds new and changed notes/);
        expect(sidecarWaitCopy({
            role: 'consumer', matchingReady: false, incomplete: false, dataless: false,
            matchingProducers: 0, stalePeerCount: 0, waiting: false,
        })).toMatch(/uses this device’s local index/);
    });
});
