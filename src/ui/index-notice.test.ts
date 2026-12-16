import { describe, it, expect } from 'vitest';
import {
    indexBannerSpec,
    indexLoadSpec,
    resolveIndexLoadPhase,
    resolveCliSearchGate,
    resolveIndexUiStatus,
    classifyCatchUpPresentation,
    MINOR_CATCHUP_FRACTION,
    resolveSidecarWait,
    sidecarHydrateHealedIndex,
    retainIndexInventory,
    effectiveModalChunks,
    indexFooterStatus,
    INDEX_STALE_MSG,
    INDEX_SYNCING_MSG,
    INDEX_WAITING_SIDECAR_MSG,
    INDEX_PEER_AHEAD_MSG,
    INDEX_RESTORING_MSG,
    INDEX_RESTORING_TITLE,
    INDEX_BUILDING_MSG,
    INDEX_BUILDING_TITLE,
    INDEX_STARTING_MSG,
    INDEX_STARTING_TITLE,
    INDEX_STARTING_LABEL,
    INDEX_RESTORING_LABEL,
    INDEX_ERROR_LABEL,
    INDEX_INDEXING_LABEL,
    INDEX_UPDATING_LABEL,
    INDEX_FLUSH_UPDATING_HELP,
    INDEX_STATUS_HELP,
    INDEX_MODEL_LOADING_LABEL,
    INDEX_NO_INDEX_LABEL,
    INDEX_NO_INDEX_TITLE,
    INDEX_UP_TO_DATE_LABEL,
    CLI_SEARCH_GATE_STARTING,
    CLI_SEARCH_WARMING,
    CLI_SEARCH_GATE_RESTORING,
    CLI_SEARCH_GATE_INDEXING,
    CLI_SEARCH_GATE_NO_INDEX,
    CLI_SEARCH_GATE_LOCKED,
    CLI_SEARCH_GATE_STUCK,
    INDEX_LOCKED_MSG,
    INDEX_LOCKED_TITLE,
    INDEX_LOCKED_LABEL,
    INDEX_STUCK_MSG,
    INDEX_STUCK_TITLE,
    INDEX_STUCK_LABEL,
    INDEX_RECOVERY_STALL_DESC,
    isIndexWaitKind,
    type IndexFooterInput,
} from './index-notice';
import { IndexStatusReporter } from './index-status-report';

describe('indexBannerSpec', () => {
    it('returns null for a healthy index', () => {
        expect(indexBannerSpec('healthy', null)).toBeNull();
    });

    it('surfaces the boot-watchdog stuck state with recovery actions', () => {
        const spec = indexBannerSpec('degraded', 'stuck');
        expect(spec?.message).toBe(INDEX_STUCK_MSG);
        expect(spec?.tone).toBe('warn');
        expect(spec?.showAction).toBe(true);
        // Stuck wins regardless of health — a startup that never became searchable
        // must not be hidden by a coincidentally 'healthy' health value.
        expect(indexBannerSpec('healthy', 'stuck')?.showAction).toBe(true);
    });

    it('returns null for a drift degradation — that is not a version change', () => {
        expect(indexBannerSpec('degraded', 'drift')).toBeNull();
    });

    it('returns null for a reasonless degradation (e.g. the drained heal)', () => {
        expect(indexBannerSpec('degraded', null)).toBeNull();
    });

    it('returns null while drift recovery runs with no version reason (recovering + null)', () => {
        expect(indexBannerSpec('recovering', null)).toBeNull();
    });

    it('returns the warning stale banner (with action) for a degraded version mismatch', () => {
        const spec = indexBannerSpec('degraded', 'version');
        expect(spec).not.toBeNull();
        expect(spec!.message).toBe(INDEX_STALE_MSG);
        expect(spec!.tone).toBe('warn');
        expect(spec!.showAction).toBe(true);
    });

    it('returns the calm syncing banner (no action) only when a peer index is actually on its way (peerSyncPending=true)', () => {
        const spec = indexBannerSpec('recovering', 'version', true);
        expect(spec).not.toBeNull();
        expect(spec!.message).toBe(INDEX_SYNCING_MSG);
        expect(spec!.tone).toBe('info');
        expect(spec!.showAction).toBe(false);
    });

    // Regression (relevance/UX audit 2026-06-29): the LOCAL drift-recovery ladder sets
    // indexHealth='recovering' over a version-stale index with NO peer. The banner must
    // NOT claim "syncing from another device" then — it's a single-device vault. Driving
    // the syncing banner off peerSyncPending (not health) keeps this cell silent.
    it('stays silent during local drift recovery over a version-stale index with no peer (recovering + version, peerSyncPending=false)', () => {
        expect(indexBannerSpec('recovering', 'version', false)).toBeNull();
        expect(indexBannerSpec('recovering', 'version')).toBeNull(); // default arg = no peer
    });

    it('lets the peer signal dominate health — a degraded version index with a peer still reads as syncing', () => {
        expect(indexBannerSpec('degraded', 'version', true)?.message).toBe(INDEX_SYNCING_MSG);
    });

    it('never lets the peer signal override a non-version reason (drift stays silent)', () => {
        expect(indexBannerSpec('recovering', 'drift', true)).toBeNull();
    });

    it('returns the "update Seek" warning (no reindex button) when a peer index is newer (peer-ahead)', () => {
        const spec = indexBannerSpec('degraded', 'peer-ahead');
        expect(spec).not.toBeNull();
        expect(spec!.message).toBe(INDEX_PEER_AHEAD_MSG);
        expect(spec!.tone).toBe('warn');
        expect(spec!.showAction).toBe(false);
    });

    it('peer-ahead is independent of health (the local index matches the build)', () => {
        // Set from orchestrator.peerAhead, always paired with 'degraded' in practice, but
        // the reason alone decides the banner — so it must not depend on the health value.
        expect(indexBannerSpec('healthy', 'peer-ahead')?.message).toBe(INDEX_PEER_AHEAD_MSG);
    });

    it('waiting for producer files names the wait even when identity already matches', () => {
        const spec = indexBannerSpec('healthy', null, false, true);
        expect(spec?.message).toBe(INDEX_WAITING_SIDECAR_MSG);
        expect(spec?.tone).toBe('info');
        expect(spec?.showAction).toBe(false);
        expect(indexBannerSpec('recovering', 'version', true, true)?.message).toBe(INDEX_WAITING_SIDECAR_MSG);
        expect(indexBannerSpec('degraded', 'peer-ahead', false, true)?.message).toBe(INDEX_PEER_AHEAD_MSG);
    });
});

describe('resolveIndexLoadPhase', () => {
    const idle = {
        hydrating: false,
        catchUpPending: false,
        catchUpRunning: false,
        flushing: false,
        writing: false,
    };

    it('prefers hydrating over writing/indexing flags (sidecar restore holds the mutex)', () => {
        expect(resolveIndexLoadPhase({ ...idle, hydrating: true, writing: true, catchUpPending: true })).toBe('hydrating');
    });

    it('does not treat queued catch-up as indexing before embeds run', () => {
        expect(resolveIndexLoadPhase({ ...idle, catchUpPending: true })).toBe('idle');
    });

    it('treats catch-up as indexing only once it is running', () => {
        expect(resolveIndexLoadPhase({ ...idle, catchUpRunning: true })).toBe('indexing');
    });

    it('treats an active reindex task as indexing', () => {
        expect(resolveIndexLoadPhase({ ...idle, indexing: true })).toBe('indexing');
    });

    it('is idle when boot is done and nothing is pending', () => {
        expect(resolveIndexLoadPhase(idle)).toBe('idle');
    });

    it('does not treat cache warming as note indexing', () => {
        expect(resolveIndexLoadPhase({ ...idle })).toBe('idle');
    });
});

describe('indexLoadSpec', () => {
    it('stays resting when the store cannot be read yet and boot is idle', () => {
        expect(indexLoadSpec({ chunks: null, phase: 'idle' }).kind).toBe('resting');
    });

    it('shows starting copy when the chunk probe has not returned yet but boot is still warming', () => {
        const spec = indexLoadSpec({ chunks: null, phase: 'hydrating' });
        expect(spec.kind).toBe('starting');
        expect(spec.title).toBe(INDEX_STARTING_TITLE);
        expect(spec.message).toBe(INDEX_STARTING_MSG);
        expect(spec.showAction).toBe(false);
    });

    it('does not claim an empty vault while starting up', () => {
        const spec = indexLoadSpec({ chunks: 0, phase: 'hydrating' });
        expect(spec.kind).toBe('starting');
        expect(spec.message).toBe(INDEX_STARTING_MSG);
        expect(spec.showAction).toBe(false);
    });

    it('shows the stuck state with recovery actions when the boot watchdog fired', () => {
        const spec = indexLoadSpec({ chunks: 0, phase: 'hydrating', uiHealth: 'stuck' });
        expect(spec.kind).toBe('stuck');
        expect(spec.title).toBe(INDEX_STUCK_TITLE);
        expect(spec.message).toBe(INDEX_STUCK_MSG);
        expect(spec.showAction).toBe(true);
    });

    it('stuck beats the populated-index resting shortcut (partial index never searchable)', () => {
        // A partial index must not present a reassuring resting body while startup is
        // wedged — the user needs the recovery affordance.
        expect(indexLoadSpec({ chunks: 1200, phase: 'hydrating', uiHealth: 'stuck' }).kind).toBe('stuck');
        expect(indexLoadSpec({ chunks: 1200, phase: 'idle', uiHealth: 'stuck' }).showAction).toBe(true);
    });

    it('says Indexing only while a real index pass is running', () => {
        expect(indexLoadSpec({ chunks: 0, phase: 'indexing' }).kind).toBe('indexing');
        expect(indexLoadSpec({ chunks: 0, phase: 'indexing' }).title).toBe(INDEX_BUILDING_TITLE);
        expect(indexLoadSpec({ chunks: 0, phase: 'indexing' }).message).toBe(INDEX_BUILDING_MSG);
    });

    it('says Starting for queued catch-up, not still-indexing, including before the chunk probe', () => {
        const pending = indexLoadSpec({ chunks: 0, phase: 'idle', catchUpPending: true });
        expect(pending.kind).toBe('starting');
        expect(pending.title).toBe(INDEX_STARTING_TITLE);
        expect(pending.message).toBe(INDEX_STARTING_MSG);
        expect(indexLoadSpec({ chunks: null, phase: 'idle', catchUpPending: true }).kind).toBe('starting');
    });

    it('shows onboarding only when idle with zero chunks', () => {
        const spec = indexLoadSpec({ chunks: 0, phase: 'idle' });
        expect(spec.kind).toBe('onboarding');
        expect(spec.title).toBe(INDEX_NO_INDEX_TITLE);
        expect(spec.showAction).toBe(true);
    });

    it('keeps restore copy when idle-empty but a peer sidecar is still expected', () => {
        const spec = indexLoadSpec({ chunks: 0, phase: 'idle', waitingForSidecar: true });
        expect(spec.kind).toBe('restoring');
        expect(spec.title).toBe(INDEX_RESTORING_TITLE);
        expect(spec.message).toBe(INDEX_RESTORING_MSG);
        expect(spec.showAction).toBe(false);
    });

    it('is resting once any chunks exist, even mid-index', () => {
        expect(indexLoadSpec({ chunks: 12, phase: 'hydrating' }).kind).toBe('resting');
        expect(indexLoadSpec({ chunks: 12, phase: 'indexing' }).kind).toBe('resting');
    });

    it('blocks on a full rebuild even when chunks already exist', () => {
        const spec = indexLoadSpec({ chunks: 1200, phase: 'indexing', jobKind: 'full' });
        expect(spec.kind).toBe('indexing');
        expect(spec.message).toBe(INDEX_BUILDING_MSG);
    });

    it('rests on Ready + stale zero probe when inventory is populated', () => {
        expect(indexLoadSpec({
            chunks: 0,
            inventoryChunks: 412,
            uiHealth: 'ok',
            phase: 'indexing',
        }).kind).toBe('resting');
    });
});

describe('effectiveModalChunks', () => {
    it('uses inventory when Ready and the modal probe read zero', () => {
        expect(effectiveModalChunks(0, 'ok', 412)).toBe(412);
    });

    it('does not override when uiHealth is indexing', () => {
        expect(effectiveModalChunks(0, 'indexing', 412)).toBe(0);
    });

    it('passes through a positive probe unchanged', () => {
        expect(effectiveModalChunks(120, 'ok', 412)).toBe(120);
    });
});

describe('indexFooterStatus', () => {
    const idle: IndexFooterInput = {
        kind: 'resting',
        modelReady: true,
        phase: 'idle',
        health: 'healthy',
        reason: null,
        peerSyncPending: false,
    };

    it('is up to date when the model is ready and the index is populated and idle', () => {
        expect(indexFooterStatus(idle)).toMatchObject({
            kind: 'up-to-date',
            label: INDEX_UP_TO_DATE_LABEL,
            icon: 'check',
            tone: 'good',
            showInfo: true,
            help: INDEX_STATUS_HELP.ok,
        });
    });

    it('stays Ready when canonical uiHealth is ok during cache warm (phase indexing)', () => {
        expect(indexFooterStatus({ ...idle, uiHealth: 'ok', phase: 'indexing' })).toMatchObject({
            kind: 'up-to-date',
            label: INDEX_UP_TO_DATE_LABEL,
        });
    });

    it('says Loading model on a populated index while the model is cold', () => {
        expect(indexFooterStatus({ ...idle, modelReady: false })).toMatchObject({
            kind: 'model-loading',
            label: INDEX_MODEL_LOADING_LABEL,
            icon: 'rotate-cw',
            tone: 'warn',
            showInfo: true,
        });
    });

    it('says Starting only for generic boot chrome, not an in-flight hydrate walk', () => {
        expect(indexFooterStatus({ ...idle, kind: 'starting' })).toMatchObject({
            kind: 'starting',
            label: INDEX_STARTING_LABEL,
        });
        expect(indexFooterStatus({ ...idle, phase: 'hydrating' })).toMatchObject({
            kind: 'restoring',
            label: INDEX_RESTORING_LABEL,
            icon: 'rotate-cw',
            tone: 'info',
        });
    });

    it('says Restoring while a peer sidecar is expected or a peer index is on its way', () => {
        expect(indexFooterStatus({ ...idle, kind: 'restoring' })).toMatchObject({
            kind: 'restoring',
            label: INDEX_RESTORING_LABEL,
        });
        expect(indexFooterStatus({ ...idle, waitingForSidecar: true }).kind).toBe('restoring');
        expect(indexFooterStatus({ ...idle, peerSyncPending: true }).kind).toBe('restoring');
    });

    it('uses a blue info tone for starting and restoring', () => {
        expect(indexFooterStatus({ ...idle, kind: 'starting' }).tone).toBe('info');
        expect(indexFooterStatus({ ...idle, kind: 'restoring' }).tone).toBe('info');
        expect(indexFooterStatus({ ...idle, peerSyncPending: true }).tone).toBe('info');
    });

    it('keeps footer labels to one word', () => {
        for (const spec of [
            indexFooterStatus(idle),
            indexFooterStatus({ ...idle, kind: 'starting' }),
            indexFooterStatus({ ...idle, kind: 'restoring' }),
            indexFooterStatus({ ...idle, kind: 'indexing' }),
            indexFooterStatus({ ...idle, kind: 'onboarding' }),
            indexFooterStatus({ ...idle, modelReady: false }),
            indexFooterStatus({ ...idle, health: 'degraded' }),
            indexFooterStatus({ ...idle, peerSyncPending: true }),
        ]) {
            expect(spec.label).not.toMatch(/\s/);
        }
    });

    it('is Index error when degraded or peer-ahead', () => {
        expect(indexFooterStatus({ ...idle, health: 'degraded' })).toMatchObject({
            kind: 'error',
            label: INDEX_ERROR_LABEL,
            icon: 'alert-triangle',
            tone: 'bad',
        });
        expect(indexFooterStatus({ ...idle, reason: 'peer-ahead' }).kind).toBe('error');
    });

    it('is Indexing… while indexing, using the status-bar badge not rotate-cw', () => {
        expect(indexFooterStatus({ ...idle, kind: 'indexing' })).toMatchObject({
            kind: 'indexing',
            label: INDEX_INDEXING_LABEL,
            icon: '',
            tone: 'accent',
            badgeCount: null,
        });
        expect(indexFooterStatus({ ...idle, kind: 'indexing', job: { done: 0, total: 15 } })).toMatchObject({
            kind: 'indexing',
            icon: '',
            badgeCount: 15,
        });
        expect(indexFooterStatus({ ...idle, kind: 'indexing' }).icon).not.toBe('rotate-cw');
        expect(indexFooterStatus({ ...idle, phase: 'indexing' }).kind).toBe('indexing');
        expect(indexFooterStatus({ ...idle, job: { done: 0, total: 15 } })).toMatchObject({
            kind: 'indexing',
            badgeCount: 15,
            icon: '',
        });
    });

    it('says Updating when inventory is complete and an incremental flush is still active', () => {
        const report = {
            mode: 'updating' as const,
            compact: INDEX_UPDATING_LABEL,
            tone: 'warn',
            health: 'updating' as const,
            help: INDEX_STATUS_HELP.updating,
        };
        expect(indexFooterStatus({
            ...idle,
            phase: 'indexing',
            remaining: 0,
            statusReport: report as IndexFooterInput['statusReport'],
        })).toMatchObject({
            kind: 'updating',
            label: INDEX_UPDATING_LABEL,
            icon: 'rotate-cw',
            tone: 'warn',
            showInfo: true,
            help: INDEX_FLUSH_UPDATING_HELP,
        });
        expect(indexFooterStatus({
            ...idle,
            phase: 'indexing',
            remaining: 0,
            statusReport: report as IndexFooterInput['statusReport'],
        }).badgeCount).toBeUndefined();
        expect(indexFooterStatus({
            ...idle,
            kind: 'indexing',
            phase: 'indexing',
            remaining: 0,
            dirtyQueueSize: 3,
            flushing: true,
            statusReport: {
                mode: 'indexing',
                compact: INDEX_INDEXING_LABEL,
                tone: 'accent',
                health: 'indexing',
            },
        })).toMatchObject({
            kind: 'updating',
            showInfo: true,
            help: INDEX_FLUSH_UPDATING_HELP,
        });
        expect(indexFooterStatus({
            ...idle,
            kind: 'indexing',
            phase: 'indexing',
            remaining: 0,
            dirtyQueueSize: 0,
            flushing: true,
            statusReport: {
                mode: 'indexing',
                compact: INDEX_INDEXING_LABEL,
                tone: 'accent',
                health: 'indexing',
            },
        }).showInfo).toBe(true);
    });

    it('energy-saver held catch-up is compact Paused with (i), not an indexing badge', () => {
        expect(indexFooterStatus({
            ...idle,
            statusReport: {
                mode: 'catch-up-paused',
                compact: 'Paused',
                tone: 'mid',
                health: 'ok',
                help: INDEX_STATUS_HELP['catch-up-paused'],
            },
            job: { done: 0, total: 4, kind: 'catchup' },
            remaining: 4,
        })).toMatchObject({
            label: 'Paused',
            icon: 'pause',
            tone: 'mid',
            showInfo: true,
            help: INDEX_STATUS_HELP['catch-up-paused'],
        });
        expect(indexFooterStatus({
            ...idle,
            statusReport: {
                mode: 'catch-up-paused',
                compact: 'Paused',
                tone: 'mid',
                health: 'ok',
                help: INDEX_STATUS_HELP['catch-up-paused'],
            },
            job: { done: 0, total: 4, kind: 'catchup' },
        }).badgeCount).toBeUndefined();
    });

    it('puts extra copy on a hoverable (i) for every footer kind', () => {
        const cases: IndexFooterInput[] = [
            idle,
            { ...idle, kind: 'starting' },
            { ...idle, kind: 'restoring' },
            { ...idle, kind: 'indexing', job: { done: 0, total: 12 } },
            { ...idle, uiHealth: 'updating' },
            { ...idle, modelReady: false },
            { ...idle, health: 'degraded' },
            { ...idle, kind: 'onboarding' },
            { ...idle, uiHealth: 'locked' },
            { ...idle, uiHealth: 'stuck' },
            {
                ...idle,
                statusReport: {
                    mode: 'catching-up',
                    compact: INDEX_INDEXING_LABEL,
                    tone: 'accent',
                    health: 'indexing',
                    help: INDEX_STATUS_HELP['catching-up'],
                },
            },
            {
                ...idle,
                statusReport: {
                    mode: 'verifying',
                    compact: INDEX_STARTING_LABEL,
                    tone: 'info',
                    health: 'starting',
                    help: INDEX_STATUS_HELP.verifying,
                },
            },
            {
                ...idle,
                statusReport: {
                    mode: 'recovering',
                    compact: INDEX_RESTORING_LABEL,
                    tone: 'info',
                    health: 'restoring',
                    help: INDEX_STATUS_HELP.recovering,
                },
            },
        ];
        for (const input of cases) {
            const spec = indexFooterStatus(input);
            expect(spec.showInfo, spec.kind).toBe(true);
            expect(spec.help, spec.kind).toBeTruthy();
        }
    });

    it('says Starting during embed-free drift recovery, not Indexing', () => {
        expect(indexFooterStatus({ ...idle, health: 'recovering' })).toMatchObject({
            kind: 'starting',
            label: INDEX_STARTING_LABEL,
            icon: 'rotate-cw',
            tone: 'info',
        });
    });

    it('is No index only when idle-empty and the model is ready', () => {
        expect(indexFooterStatus({ ...idle, kind: 'onboarding' })).toMatchObject({
            kind: 'no-index',
            label: INDEX_NO_INDEX_LABEL,
            icon: 'circle-off',
            tone: 'mid',
        });
    });

    it('priority: restoring > starting > error > indexing > model-loading > no-index > up-to-date', () => {
        expect(indexFooterStatus({
            ...idle, peerSyncPending: true, kind: 'starting', health: 'degraded', modelReady: false,
        }).kind).toBe('restoring');
        expect(indexFooterStatus({
            ...idle, kind: 'restoring', health: 'degraded', phase: 'indexing', modelReady: false,
        }).kind).toBe('restoring');
        expect(indexFooterStatus({
            ...idle, kind: 'starting', health: 'degraded', phase: 'indexing', modelReady: false,
        }).kind).toBe('starting');
        expect(indexFooterStatus({
            ...idle, phase: 'hydrating', health: 'degraded', modelReady: false,
        }).kind).toBe('restoring');
        expect(indexFooterStatus({
            ...idle, health: 'degraded', phase: 'indexing', modelReady: false,
        }).kind).toBe('error');
        expect(indexFooterStatus({
            ...idle, reason: 'peer-ahead', kind: 'indexing', modelReady: false,
        }).kind).toBe('error');
        expect(indexFooterStatus({
            ...idle, phase: 'indexing', modelReady: false, kind: 'onboarding',
        }).kind).toBe('indexing');
        expect(indexFooterStatus({
            ...idle, health: 'recovering', modelReady: false, kind: 'onboarding',
        }).kind).toBe('starting');
        expect(indexFooterStatus({
            ...idle, job: { done: 0, total: 15 }, modelReady: false, kind: 'resting',
        }).kind).toBe('indexing');
        expect(indexFooterStatus({
            ...idle, uiHealth: 'starting', job: { done: 0, total: 15 }, kind: 'resting',
        }).kind).toBe('starting');
        expect(indexFooterStatus({ ...idle, kind: 'onboarding', modelReady: false }).kind).toBe('model-loading');
        expect(indexFooterStatus({ ...idle, kind: 'onboarding' }).kind).toBe('no-index');
        expect(indexFooterStatus(idle).kind).toBe('up-to-date');
    });
});

describe('isIndexWaitKind', () => {
    it('is the Starting / Restoring / Indexing UI path', () => {
        expect(isIndexWaitKind('starting')).toBe(true);
        expect(isIndexWaitKind('restoring')).toBe(true);
        expect(isIndexWaitKind('indexing')).toBe(true);
        expect(isIndexWaitKind('resting')).toBe(false);
        expect(isIndexWaitKind('onboarding')).toBe(false);
    });
});

describe('resolveCliSearchGate', () => {
    it('soft-warms during hydrate / starting on a populated store (lexical fallback, not a refusal)', () => {
        expect(resolveCliSearchGate({ warmPhase: 'starting', uiHealth: 'starting', chunks: 10514 }))
            .toBe(CLI_SEARCH_WARMING);
    });

    it('soft-warms during sidecar restore when some chunks already exist', () => {
        expect(resolveCliSearchGate({ warmPhase: 'restoring', uiHealth: 'restoring', chunks: 12 }))
            .toBe(CLI_SEARCH_WARMING);
    });

    it('hard-blocks during starting with an empty store (nothing to serve)', () => {
        expect(resolveCliSearchGate({ warmPhase: 'starting', uiHealth: 'starting', chunks: 0 }))
            .toBe(CLI_SEARCH_GATE_STARTING);
    });

    it('hard-blocks during restoring with an unknown store probe', () => {
        expect(resolveCliSearchGate({ warmPhase: 'restoring', uiHealth: 'restoring', chunks: null }))
            .toBe(CLI_SEARCH_GATE_RESTORING);
    });

    it('allows search on a populated index during catch-up / indexing', () => {
        expect(resolveCliSearchGate({ warmPhase: null, uiHealth: 'indexing', chunks: 120, fullJobActive: false }))
            .toBeNull();
    });

    it('blocks during a full rebuild even when chunks already exist', () => {
        expect(resolveCliSearchGate({ warmPhase: null, uiHealth: 'indexing', chunks: 1200, fullJobActive: true }))
            .toBe(CLI_SEARCH_GATE_INDEXING);
    });

    it('full rebuild outranks the soft warming state (populated + fullJobActive blocks)', () => {
        expect(resolveCliSearchGate({ warmPhase: 'starting', uiHealth: 'starting', chunks: 1200, fullJobActive: true }))
            .toBe(CLI_SEARCH_GATE_INDEXING);
    });

    it('blocks when inventory is empty', () => {
        expect(resolveCliSearchGate({ warmPhase: null, uiHealth: 'none', chunks: 0 }))
            .toBe(CLI_SEARCH_GATE_NO_INDEX);
        expect(resolveCliSearchGate({ warmPhase: null, uiHealth: 'ok', chunks: 0 }))
            .toBe(CLI_SEARCH_GATE_NO_INDEX);
    });

    it('allows degraded search when uiHealth is error but chunks exist', () => {
        expect(resolveCliSearchGate({ warmPhase: null, uiHealth: 'error', chunks: 50 })).toBeNull();
    });

    it('reports the stuck state instead of an optimistic warming message', () => {
        // Without this, a wedged startup reported "still loading"/"warming up" forever
        // and gave the CLI/diagnostics no signal that recovery actions are needed.
        expect(resolveCliSearchGate({ warmPhase: 'starting', uiHealth: 'stuck', chunks: null }))
            .toBe(CLI_SEARCH_GATE_STUCK);
        expect(resolveCliSearchGate({ warmPhase: null, uiHealth: 'stuck', chunks: 120 }))
            .toBeNull();
    });

    it('is ready when warm phase is clear, uiHealth ok, and chunks > 0', () => {
        expect(resolveCliSearchGate({ warmPhase: null, uiHealth: 'ok', chunks: 412 })).toBeNull();
    });

    it('soft-warms right after reload when store is populated and uiHealth is ok but resident frame/BM25 warm is still pending', () => {
        // Post-markIndexGoodEnough / pre-bootComplete window: warmPhase is null and
        // uiHealth is ok, yet frameCache/bm25Cache are not ready yet.
        expect(resolveCliSearchGate({
            warmPhase: null,
            uiHealth: 'ok',
            chunks: 15896,
            frameWarmPending: true,
        })).toBe(CLI_SEARCH_WARMING);

        // Once frame/BM25 are warm (or bootComplete), the gate clears.
        expect(resolveCliSearchGate({
            warmPhase: null,
            uiHealth: 'ok',
            chunks: 15896,
            frameWarmPending: false,
        })).toBeNull();
    });
});

describe('resolveIndexUiStatus', () => {
    const idle = {
        booting: false,
        hydrating: false,
        waitingForSidecar: false,
        peerSyncPending: false,
        health: 'healthy' as const,
        reason: null,
        indexing: false,
        job: null as { done: number; total: number } | null,
        searchableChunks: 100,
        inventoryFiles: 40,
    };

    it('hydrating + writing + job is Restoring during boot, never Starting or Indexing', () => {
        expect(resolveIndexUiStatus({
            ...idle, booting: true, hydrating: true, indexing: true, job: { done: 0, total: 15 }, searchableChunks: 0, inventoryFiles: 0,
        })).toBe('restoring');
    });

    it('Consumer boot without a hydrate job yet is Restoring, not Starting up', () => {
        expect(resolveIndexUiStatus({
            ...idle, booting: true, mayFullReindex: false, searchableChunks: null, inventoryFiles: 0,
        })).toBe('restoring');
    });

    it('Producer boot without hydrate stays Starting', () => {
        expect(resolveIndexUiStatus({
            ...idle, booting: true, mayFullReindex: true, searchableChunks: null, inventoryFiles: 0,
        })).toBe('starting');
    });

    it('periodic hydrate (not booting) is Restoring, never Indexing', () => {
        expect(resolveIndexUiStatus({
            ...idle, hydrating: true, indexing: true, job: { done: 0, total: 8 },
        })).toBe('restoring');
    });

    it('greedy background hydrate after good-enough gate is Indexing', () => {
        expect(resolveIndexUiStatus({
            ...idle, hydrating: true, goodEnough: true,
        })).toBe('indexing');
    });

    it('drop+hydrate: empty inventory stays Restoring even if goodEnough was still latched', () => {
        expect(resolveIndexUiStatus({
            ...idle, hydrating: true, goodEnough: true, searchableChunks: 0, inventoryFiles: 0,
            indexing: true, job: { done: 0, total: 40 },
        })).toBe('restoring');
    });

    it('empty-after-drop idle is None, not Indexing, until catch-up or hydrate starts', () => {
        expect(resolveIndexUiStatus({
            ...idle, searchableChunks: 0, inventoryFiles: 0,
        })).toBe('none');
    });

    it('startup cache warm after hydrate is Starting, not Indexing', () => {
        expect(resolveIndexUiStatus({ ...idle, booting: true })).toBe('starting');
    });

    it('non-startup cache warm with searchable chunks is Ready', () => {
        expect(resolveIndexUiStatus(idle)).toBe('ok');
    });

    it('degraded + indexing is Error', () => {
        expect(resolveIndexUiStatus({ ...idle, health: 'degraded', reason: 'version', indexing: true })).toBe('error');
    });

    it('real catch-up with a job is Updating when pass is large vs inventory', () => {
        expect(resolveIndexUiStatus({
            ...idle, goodEnough: true, indexing: true,
            inventoryFiles: 40, job: { done: 3, total: 15, kind: 'catchup' },
        })).toBe('updating');
    });

    it('footer uses catch-up-presentation SSOT: 1-file pass is Ready, not Indexing counts', () => {
        const idleFooter: IndexFooterInput = {
            kind: 'indexing',
            modelReady: true,
            phase: 'indexing',
            health: 'healthy',
            reason: null,
            peerSyncPending: false,
            goodEnough: true,
            inventoryFiles: 244,
            job: { done: 0, total: 1, kind: 'catchup' },
        };
        expect(indexFooterStatus(idleFooter)).toMatchObject({
            kind: 'up-to-date',
            label: INDEX_UP_TO_DATE_LABEL,
            icon: 'check',
            tone: 'good',
        });
        expect(indexFooterStatus(idleFooter).badgeCount).toBeUndefined();
        const moderate = indexFooterStatus({
            ...idleFooter,
            job: { done: 0, total: 60, kind: 'catchup' },
            inventoryFiles: 3000,
        });
        expect(moderate).toMatchObject({
            kind: 'updating',
            label: INDEX_UPDATING_LABEL,
        });
        expect(moderate.badgeCount).toBe(60);
        const tinyRunning = IndexStatusReporter.compute({
            booting: false,
            bootDecisionPending: false,
            hydrating: false,
            goodEnough: true,
            waitingForSidecar: false,
            peerSyncPending: false,
            health: 'healthy',
            reason: null,
            indexing: true,
            catchUpPending: true,
            catchUpRunning: true,
            searchableChunks: 800,
            inventoryFiles: 3000,
            stuck: false,
            energySaver: true,
            jobKind: 'catchup',
            job: { done: 0, total: 4 },
        });
        expect(indexFooterStatus({
            kind: 'indexing',
            modelReady: true,
            phase: 'indexing',
            goodEnough: true,
            inventoryFiles: 3000,
            job: { done: 0, total: 4, kind: 'catchup' },
            remaining: 4,
            statusReport: tinyRunning,
        })).toMatchObject({
            kind: 'up-to-date',
            label: INDEX_UP_TO_DATE_LABEL,
            tone: 'good',
        });
        expect(indexFooterStatus({
            kind: 'indexing',
            modelReady: true,
            phase: 'indexing',
            goodEnough: true,
            inventoryFiles: 3000,
            job: { done: 0, total: 4, kind: 'catchup' },
            remaining: 4,
            statusReport: tinyRunning,
        }).badgeCount).toBeUndefined();
    });

    it('quiet catch-up on a hydrated vault is Ready, not Updating or Indexing', () => {
        expect(resolveIndexUiStatus({
            ...idle, goodEnough: true, indexing: true,
            inventoryFiles: 3000, job: { done: 0, total: 59, kind: 'catchup' },
        })).toBe('ok');
        expect(resolveIndexUiStatus({
            ...idle, goodEnough: true, indexing: true,
            inventoryFiles: 3000, job: { done: 0, total: 60, kind: 'catchup' },
        })).toBe('updating');
    });

    it('full reindex never uses quiet Updating', () => {
        expect(resolveIndexUiStatus({
            ...idle, goodEnough: true, indexing: true,
            inventoryFiles: 3000, job: { done: 0, total: 5, kind: 'full' },
        })).toBe('indexing');
    });

    it('queued catch-up on a populated index is Ready, not Indexing', () => {
        expect(resolveIndexUiStatus({ ...idle, catchUpPending: true })).toBe('ok');
    });

    it('queued catch-up on an empty probed index is Starting, not None or Indexing', () => {
        expect(resolveIndexUiStatus({
            ...idle, catchUpPending: true, searchableChunks: 0, inventoryFiles: 0,
        })).toBe('starting');
    });

    it('zero files with positive chunks is Ready, not None', () => {
        expect(resolveIndexUiStatus({ ...idle, inventoryFiles: 0, searchableChunks: 12 })).toBe('ok');
    });

    it('empty idle inventory is None', () => {
        expect(resolveIndexUiStatus({ ...idle, searchableChunks: 0, inventoryFiles: 0 })).toBe('none');
    });

    it('unprobed inventory is Starting, never Ready', () => {
        expect(resolveIndexUiStatus({ ...idle, searchableChunks: null })).toBe('starting');
    });

    it('boot decision pending is Starting until scheduling runs', () => {
        expect(resolveIndexUiStatus({ ...idle, bootDecisionPending: true })).toBe('starting');
    });

    it('storeLocked beats starting, ready, and goodEnough', () => {
        expect(resolveIndexUiStatus({ ...idle, storeLocked: true })).toBe('locked');
        expect(resolveIndexUiStatus({
            ...idle, storeLocked: true, booting: true, searchableChunks: null,
        })).toBe('locked');
        expect(resolveIndexUiStatus({
            ...idle, storeLocked: true, goodEnough: true, hydrating: true,
        })).toBe('locked');
    });

    it('indexing stall copy points at Recover Resume indexing before rebuild', () => {
        expect(INDEX_RECOVERY_STALL_DESC).toContain('Indexing stopped making progress');
        expect(INDEX_RECOVERY_STALL_DESC).toContain('Resume indexing');
    });

    it('stuck outranks a leftover indexing job so Recover is shown', () => {
        expect(resolveIndexUiStatus({ ...idle, stuck: true, indexing: true, job: { done: 0, total: 42 } })).toBe('stuck');
    });

    it('boot watchdog stuck outranks starting and restoring, but not locked', () => {
        // The whole point of the watchdog: a boot that never becomes searchable must
        // not read as perpetual Starting. Stuck beats booting/hydrating/waiting.
        expect(resolveIndexUiStatus({ ...idle, stuck: true, booting: true })).toBe('stuck');
        expect(resolveIndexUiStatus({ ...idle, stuck: true, hydrating: true })).toBe('stuck');
        expect(resolveIndexUiStatus({ ...idle, stuck: true, waitingForSidecar: true })).toBe('stuck');
        expect(resolveIndexUiStatus({ ...idle, stuck: true, searchableChunks: null })).toBe('stuck');
        // Store-locked has its own recovery ladder and stays the more specific state.
        expect(resolveIndexUiStatus({ ...idle, stuck: true, storeLocked: true })).toBe('locked');
    });
});

describe('classifyCatchUpPresentation', () => {
    it(`uses ${MINOR_CATCHUP_FRACTION} of indexed files as the quiet vs moderate boundary`, () => {
        const base = {
            goodEnough: true,
            inventoryFiles: 3000,
            indexingActive: true,
            job: { done: 0, total: 59, kind: 'catchup' as const },
        };
        expect(classifyCatchUpPresentation(base)).toBe('quiet');
        expect(classifyCatchUpPresentation({ ...base, job: { ...base.job!, total: 60 } })).toBe('moderate');
        expect(classifyCatchUpPresentation({ ...base, goodEnough: false })).toBeNull();
        expect(classifyCatchUpPresentation({ ...base, job: { ...base.job!, kind: 'full' } })).toBeNull();
    });
});

describe('locked index UI', () => {
    const idleFooter: IndexFooterInput = {
        kind: 'resting',
        modelReady: true,
        uiHealth: 'locked',
    };

    it('footer shows Stuck with a bad tone when the boot watchdog fired', () => {
        expect(indexFooterStatus({ kind: 'resting', modelReady: true, uiHealth: 'stuck' })).toMatchObject({
            kind: 'stuck',
            label: INDEX_STUCK_LABEL,
            tone: 'bad',
        });
        // Carried reason also drives it (belt-and-braces when uiHealth lags).
        expect(indexFooterStatus({ kind: 'resting', modelReady: true, uiHealth: 'starting', reason: 'stuck' }).kind).toBe('stuck');
    });

    it('footer shows Locked, not Starting or Ready', () => {
        expect(indexFooterStatus(idleFooter)).toMatchObject({
            kind: 'locked',
            label: INDEX_LOCKED_LABEL,
            tone: 'bad',
        });
    });

    it('loadSpec is wait-kind with locked copy, not building-index', () => {
        const spec = indexLoadSpec({
            chunks: 0,
            phase: 'idle',
            uiHealth: 'locked',
        });
        expect(isIndexWaitKind(spec.kind)).toBe(true);
        expect(spec.title).toBe(INDEX_LOCKED_TITLE);
        expect(spec.message).toBe(INDEX_LOCKED_MSG);
        expect(spec.message).not.toContain(INDEX_BUILDING_MSG);
    });

    it('loadSpec stays locked wait even when inventory chunks exist', () => {
        const spec = indexLoadSpec({
            chunks: 1200,
            phase: 'idle',
            uiHealth: 'locked',
            inventoryChunks: 1200,
        });
        expect(spec.kind).not.toBe('resting');
        expect(isIndexWaitKind(spec.kind)).toBe(true);
        expect(spec.title).toBe(INDEX_LOCKED_TITLE);
    });

    it('CLI gate blocks search when locked even with chunks > 0', () => {
        expect(resolveCliSearchGate({
            warmPhase: null,
            uiHealth: 'locked',
            chunks: 10514,
        })).toBe(CLI_SEARCH_GATE_LOCKED);
    });
});

describe('resolveSidecarWait', () => {
    it('clears waiting on a warm no-op (accepted producer, nothing hydrated)', () => {
        expect(resolveSidecarWait({ hydrated: 0, skippedPartialNotes: 0 }, 16570)).toBe(false);
    });

    it('sets waiting only when the local index is empty and notes arrived partial', () => {
        expect(resolveSidecarWait({ hydrated: 0, skippedPartialNotes: 3 }, 0)).toBe(true);
        expect(resolveSidecarWait({ hydrated: 0, skippedPartialNotes: 3 }, 400)).toBe(false);
    });

    it('clears waiting once any chunks hydrated', () => {
        expect(resolveSidecarWait({ hydrated: 12, skippedPartialNotes: 2 }, 0)).toBe(false);
    });

    it('stays waiting for an incomplete or producer-missing folder even with local chunks', () => {
        expect(resolveSidecarWait({ hydrated: 0, skippedPartialNotes: 0, waitingForProducer: true }, 400)).toBe(true);
        expect(resolveSidecarWait({ hydrated: 0, skippedPartialNotes: 0, incompleteFolder: true }, 16570)).toBe(true);
        expect(resolveSidecarWait({ hydrated: 0, skippedPartialNotes: 0, datalessShards: 2 }, 0)).toBe(true);
    });
});

describe('sidecarHydrateHealedIndex', () => {
    it('does not treat a consumer wait or incomplete folder as a successful heal', () => {
        expect(sidecarHydrateHealedIndex({
            hydrated: 0, acceptedProducers: 2, waitingForProducer: true,
        })).toBe(false);
        expect(sidecarHydrateHealedIndex({
            hydrated: 0, acceptedProducers: 1, incompleteFolder: true,
        })).toBe(false);
        expect(sidecarHydrateHealedIndex({
            hydrated: 0, acceptedProducers: 1, datalessShards: 3,
        })).toBe(false);
    });

    it('counts a real hydrate or warm no-op accepted producer as healed', () => {
        expect(sidecarHydrateHealedIndex({ hydrated: 12, acceptedProducers: 1 })).toBe(true);
        expect(sidecarHydrateHealedIndex({ hydrated: 0, acceptedProducers: 1 })).toBe(true);
        expect(sidecarHydrateHealedIndex({ hydrated: 0, acceptedProducers: 0 })).toBe(false);
        expect(sidecarHydrateHealedIndex(null)).toBe(false);
    });
});

describe('retainIndexInventory', () => {
    it('ignores a 0/0 snapshot after a populated inventory', () => {
        expect(retainIndexInventory({ files: 2774, chunks: 10514 }, { files: 0, chunks: 0 }))
            .toEqual({ files: 2774, chunks: 10514 });
    });

    it('accepts a real empty vault when nothing was known yet', () => {
        expect(retainIndexInventory({ files: null, chunks: null }, { files: 0, chunks: 0 }))
            .toEqual({ files: 0, chunks: 0 });
    });

    it('allows a forced 0/0 after a full nuke', () => {
        expect(retainIndexInventory({ files: 12, chunks: 40 }, { files: 0, chunks: 0 }, true))
            .toEqual({ files: 0, chunks: 0 });
    });
});
