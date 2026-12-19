// Manual pause / resume of a full reindex (Tier-2 scenarios).
import { describe, it, expect, afterEach } from 'vitest';
import { Scenario } from '../test-harness/scenario';

describe('manual pause / resume (design B)', () => {
    let active: Scenario | null = null;
    const boot = async (): Promise<Scenario> => {
        const s = new Scenario();
        await s.boot();
        active = s;
        return s;
    };
    afterEach(async () => { await active?.teardown(); active = null; });

    const pauseBeforeFile = (n: number): (() => boolean) => {
        let checks = 0;
        return () => ++checks >= n;
    };

    it('commits the started files, tags the entry paused, and leaves the rest dirty', async () => {
        const s = await boot();
        s.vault.write('a.md', 'alpha note about the pixel phone camera sensor', 3000);
        s.vault.write('b.md', 'beta note about concert setlists and encores', 2000);
        s.vault.write('c.md', 'gamma note about sourdough starter hydration', 1000);

        const progress: string[] = [];
        const entry = await s.orch.reindexAll(m => progress.push(m), { isPaused: pauseBeforeFile(2) });

        expect(entry.paused).toBe(true);
        expect(entry.committedFilePaths).toEqual(['a.md']);
        expect(entry.checks.join('\n')).toContain('paused by user');

        expect((await s.orch.computeDelta()).dirty.slice().sort()).toEqual(['b.md', 'c.md']);
        expect(await s.store.getFileRecord('a.md')).not.toBeNull();
    });

    it('an ordinary (un-paused) full reindex is NOT tagged paused', async () => {
        const s = await boot();
        s.vault.write('a.md', 'a plain note that indexes to completion', 1000);
        const entry = await s.orch.reindexAll(undefined, { isPaused: () => false });
        expect(entry.paused).toBe(false);
        expect(entry.committedFilePaths).toEqual(['a.md']);
        expect((await s.orch.computeDelta()).dirty).toEqual([]);
    });

    it('resume embeds ONLY the remaining files — an unchanged committed file is never re-embedded', async () => {
        const s = await boot();
        s.vault.write('a.md', 'alpha note about the pixel phone camera sensor', 3000);
        s.vault.write('b.md', 'beta note about concert setlists and encores', 2000);
        s.vault.write('c.md', 'gamma note about sourdough starter hydration', 1000);
        await s.orch.reindexAll(undefined, { isPaused: pauseBeforeFile(2) });

        const embedded: string[] = [];
        const realEmbedBatch = s.embedder.embedBatch;
        s.embedder.embedBatch = async (texts: string[]) => { embedded.push(...texts); return realEmbedBatch(texts); };

        await s.reconcile();

        expect((await s.orch.computeDelta()).dirty).toEqual([]);
        const all = embedded.join(' | ');
        expect(all).toContain('setlists');
        expect(all).toContain('sourdough');
        expect(all).not.toContain('pixel');
    });

    it('is tolerant to notes created / edited / deleted during the pause', async () => {
        const s = await boot();
        s.vault.write('a.md', 'alpha note about the pixel phone camera sensor', 3000);
        s.vault.write('b.md', 'beta note about concert setlists and encores', 2000);
        s.vault.write('c.md', 'gamma note about sourdough starter hydration', 1000);
        await s.orch.reindexAll(undefined, { isPaused: pauseBeforeFile(3) });

        expect((await s.orch.computeDelta()).dirty).toEqual(['c.md']);

        s.vault.write('a.md', 'alpha note REWRITTEN to be about espresso extraction', 4000);
        s.vault.remove('b.md');
        s.vault.write('d.md', 'delta note freshly created during the pause', 4000);

        const delta = await s.orch.computeDelta();
        expect(delta.dirty.slice().sort()).toEqual(['a.md', 'c.md', 'd.md']);
        expect(delta.deleted).toEqual(['b.md']);

        await s.reconcile();
        expect((await s.orch.computeDelta()).dirty).toEqual([]);
        expect((await s.orch.computeDelta()).deleted).toEqual([]);
        expect(await s.store.getFileRecord('b.md')).toBeUndefined();
    });
});
