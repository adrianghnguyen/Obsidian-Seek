import 'fake-indexeddb/auto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { TFile, Notice, type App } from 'obsidian';
import { Scenario, FakeVault, fakeEmbedder } from '../test-harness/scenario';
import { IndexStore } from '../index/index-store';
import { SearchOrchestrator } from './search';
import { SearchQuery } from './search-query';
import { CacheManager } from './cache-manager';
import { IndexCoordinator } from '../index/index-coordinator';
import { DEFAULT_SETTINGS } from '../types/types';
import { SeekSearchModal } from '../ui/search-modal';
import { TelescopePreviewPane } from '../render/telescope-preview';
import { shouldDeferMassDelete } from './index-files';
import { MultiFieldBM25, ANALYZER_VERSION } from './bm25';
import { buildBm25Stamp } from './bm25-persist';
import { gzipString } from '../sidecar/gzip';
import { bm25PathFor, SIDECAR_FORMAT } from '../sidecar/sidecar';
import { writeDeviceMeta, expectationFor } from '../sidecar/sidecar-meta';
import { pluginIdentity } from '../index/identity';
import { setSidecarIndexRole } from '../embedding/platform';
import type { LocalEmbedder } from '../embedding/embedder';

class MemoryAdapter {
    files = new Map<string, string>();
    bins = new Map<string, ArrayBuffer>();

    async exists(p: string): Promise<boolean> {
        if (this.files.has(p) || this.bins.has(p)) return true;
        const prefix = p.endsWith('/') ? p : p + '/';
        for (const k of [...this.files.keys(), ...this.bins.keys()]) {
            if (k.startsWith(prefix)) return true;
        }
        return false;
    }
    async mkdir(_p: string): Promise<void> {}
    async read(p: string): Promise<string> {
        const v = this.files.get(p);
        if (v === undefined) throw new Error(`ENOENT: ${p}`);
        return v;
    }
    async write(p: string, d: string): Promise<void> { this.files.set(p, d); }
    async append(p: string, d: string): Promise<void> { this.files.set(p, (this.files.get(p) ?? '') + d); }
    async readBinary(p: string): Promise<ArrayBuffer> {
        const v = this.bins.get(p);
        if (v === undefined) throw new Error(`ENOENT: ${p}`);
        return v;
    }
    async writeBinary(p: string, d: ArrayBuffer): Promise<void> { this.bins.set(p, d); }
    async list(p: string): Promise<{ files: string[]; folders: string[] }> {
        const prefix = p.endsWith('/') ? p : p + '/';
        const files: string[] = [];
        const folders = new Set<string>();
        for (const k of [...this.files.keys(), ...this.bins.keys()]) {
            if (k.startsWith(prefix)) {
                const rest = k.slice(prefix.length);
                const slash = rest.indexOf('/');
                if (slash >= 0) folders.add(prefix + rest.slice(0, slash));
                else files.push(k);
            }
        }
        return { files, folders: [...folders] };
    }
    async stat(p: string): Promise<{ type: 'file'; ctime: number; mtime: number; size: number } | null> {
        const s = this.files.get(p);
        if (s !== undefined) return { type: 'file', ctime: 1, mtime: 1, size: s.length };
        const b = this.bins.get(p);
        if (b !== undefined) return { type: 'file', ctime: 1, mtime: 1, size: b.byteLength };
        return null;
    }
    async remove(p: string): Promise<void> { this.files.delete(p); this.bins.delete(p); }
    async rename(from: string, to: string): Promise<void> {
        if (this.files.has(from)) {
            this.files.set(to, this.files.get(from)!);
            this.files.delete(from);
        } else if (this.bins.has(from)) {
            this.bins.set(to, this.bins.get(from)!);
            this.bins.delete(from);
        }
    }
}

describe('stale moved/deleted search results', () => {
    const scenarios: Scenario[] = [];
    const makeScenario = async (): Promise<Scenario> => {
        const s = new Scenario();
        await s.boot();
        scenarios.push(s);
        return s;
    };

    afterEach(async () => {
        setSidecarIndexRole('auto');
        while (scenarios.length > 0) await scenarios.pop()!.teardown();
    });

    it('filters deleted files out of hybrid search, nameHits early-paint, lexPartial, filter browse, and exact/regex search while filling topK', async () => {
        const s = await makeScenario();
        const pad = 'Quantum entanglement telemetry notes discussing photon polarization and detector drift across lab runs.';
        s.vault.write('Notes/QuantumAlpha.md', `# Quantum Alpha\n\n${pad}`, 100);
        s.vault.write('Notes/QuantumBeta.md', `# Quantum Beta\n\n${pad}`, 200);
        s.vault.write('Notes/QuantumGamma.md', `# Quantum Gamma\n\n${pad}`, 300);
        await s.coldStart();
        await s.settleWarm();

        // Remove QuantumGamma from the vault WITHOUT running reindexDelta (stale frame)
        s.vault.remove('Notes/QuantumGamma.md');

        const partials: Array<{ source: string; paths: string[] }> = [];
        const hybrid = await s.orch.search('Quantum', 2, undefined, p => {
            partials.push({ source: p.source, paths: p.results.map(r => r.note_path) });
        });
        expect(hybrid.results.map(r => r.note_path)).not.toContain('Notes/QuantumGamma.md');
        expect(hybrid.results).toHaveLength(2);
        for (const p of partials) {
            expect(p.paths).not.toContain('Notes/QuantumGamma.md');
        }

        // Filter-only browse (empty free text)
        const browse = await s.orch.search('path:Notes/*', 2);
        expect(browse.results.map(r => r.note_path)).not.toContain('Notes/QuantumGamma.md');
        expect(browse.results).toHaveLength(2);

        // Exact literal search
        const exact = await s.orch.search('"photon polarization"', 2);
        expect(exact.results.map(r => r.note_path)).not.toContain('Notes/QuantumGamma.md');
        expect(exact.results).toHaveLength(2);

        // Regex search
        const regex = await s.orch.search('/detector drift/', 2);
        expect(regex.results.map(r => r.note_path)).not.toContain('Notes/QuantumGamma.md');
        expect(regex.results).toHaveLength(2);
    });

    it('SearchQuery fails open when thin unit mock omits getAbstractFileByPath', async () => {
        const chunk = {
            chunk_id: 'c1',
            note_path: 'Notes/Ghost.md',
            title: 'Ghost',
            heading_path: [],
            start_line: 1,
            end_line: 2,
            content: 'hello world body text for exact matching',
            score: 1,
            metadata: { tags: [], aliases: [], created: null, modified: null, properties: {} },
        };
        const frame = {
            orderedChunks: [chunk],
            orderedIds: ['c1'],
            activePacked: new Uint8Array(48),
            bytesPerVec: 48,
            residentInt8: null,
            residentScales: null,
            embDim: 384,
            validRows: [true],
            tombstoneCount: 0,
            generation: 1,
        };
        const sq = new SearchQuery({
            app: { metadataCache: {}, vault: { getMarkdownFiles: () => [] } } as any,
            store: { getBodiesMap: async () => new Map([['c1', chunk.content]]) } as any,
            cacheManager: { peekResidentFrame: () => frame } as any,
            coord: { generation: 1, isWriting: () => false } as any,
            embedder: {} as any,
            binaryWorker: {} as any,
            settings: structuredClone(DEFAULT_SETTINGS),
            logger: { append: async () => {}, appendError: async () => {} } as any,
            shouldIndex: () => true,
            delegates: {
                peekResidentFrame: () => frame as any,
                appendSearchTelemetry: async () => {},
            },
        });
        const exact = await sq.search('"exact matching"', 5);
        expect(exact.results.map(r => r.note_path)).toEqual(['Notes/Ghost.md']);
    });

    it('reindexDelta tombstones Phase-1 deletes from resident caches BEFORE Phase-2 embedding runs', async () => {
        const s = await makeScenario();
        const body = 'Alpine glacier meltwater dynamics and watershed hydrology observations across seasonal surveys.';
        for (let i = 0; i < 8; i++) {
            s.vault.write(`Notes/Keep${i}.md`, `# Keep ${i}\n\n${body}`, 100);
        }
        s.vault.write('Notes/DeleteMe.md', `# Delete Me\n\n${body}`, 100);
        s.vault.write('Notes/SlowEdit.md', `# Slow Edit\n\n${body}`, 100);
        await s.coldStart();
        await s.settleWarm();

        const orchAny = s.orch as any;
        const origEmbed = s.embedder.embedBatch;
        let embedCalled = false;
        let sawFrame: any = null;
        let liveDeleteRows: Array<{ note_path: string }> = [];

        s.vault.remove('Notes/DeleteMe.md');
        s.vault.write('Notes/SlowEdit.md', `# Slow Edit\n\n${body} Updated paragraph for re-embedding.`, 200);

        s.embedder.embedBatch = async (texts: string[]) => {
            embedCalled = true;
            sawFrame = orchAny.frameCache;
            if (sawFrame) {
                liveDeleteRows = sawFrame.orderedChunks.filter(
                    (c: { note_path: string }, i: number) => c.note_path === 'Notes/DeleteMe.md' && sawFrame.validRows[i],
                );
            }
            return origEmbed(texts);
        };

        await s.orch.reindexDelta(['Notes/SlowEdit.md'], ['Notes/DeleteMe.md'], { embed: true, explicitDeletes: true });
        expect(embedCalled).toBe(true);
        expect(sawFrame).not.toBeNull();
        expect(liveDeleteRows).toEqual([]);
    });

    it('reindexDelta with explicitDeletes: true allows bulk deletes that would otherwise trip shouldDeferMassDelete', async () => {
        const s = await makeScenario();
        const body = 'Standard note body content long enough to pass the minimum chunk character threshold comfortably.';
        for (let i = 0; i < 60; i++) {
            s.vault.write(`Notes/n${i}.md`, `# Note ${i}\n\n${body}`, 100);
        }
        await s.coldStart();
        await s.settleWarm();

        const deleted: string[] = [];
        for (let i = 0; i < 10; i++) {
            const p = `Notes/n${i}.md`;
            s.vault.remove(p);
            deleted.push(p);
        }
        // Without explicitDeletes, 10/60 is 16.7% (<50 minSuspiciousGap); test full 52/60 bulk delete
        for (let i = 10; i < 52; i++) {
            const p = `Notes/n${i}.md`;
            s.vault.remove(p);
            deleted.push(p);
        }

        const res = await s.orch.reindexDelta([], deleted, { embed: false, explicitDeletes: true });
        expect(res.deletedPaths).toBe(52);
        const remaining = await s.store.listFileRecords();
        expect(remaining.length).toBe(8);
    });

    it('carries over vectors on cold-model move (embed: false, !embedder.loaded) without calling embedBatch', async () => {
        const s = await makeScenario();
        const body = 'Botanical greenhouse humidity regulation and orchid irrigation schedules throughout winter months.';
        s.vault.write('Notes/Orchids.md', `# Orchids\n\n${body}`, 100);
        await s.coldStart();
        await s.settleWarm();

        // Simulate move to a new folder while model is cold (same basename → identical embedInput)
        s.vault.remove('Notes/Orchids.md');
        s.vault.write('Archive/Orchids.md', `# Orchids\n\n${body}`, 100);

        const embedSpy = vi.spyOn(s.embedder, 'embedBatch');
        (s.embedder as { loaded: boolean }).loaded = false;

        const res = await s.orch.reindexDelta(['Archive/Orchids.md'], ['Notes/Orchids.md'], {
            embed: false,
            explicitDeletes: true,
        });

        expect(embedSpy).not.toHaveBeenCalled();
        expect(res.carriedOver).toBe(1);
        expect(res.committedPaths).toEqual(['Archive/Orchids.md']);
        expect(await s.store.getFileRecord('Notes/Orchids.md')).toBeUndefined();
        expect(await s.store.getFileRecord('Archive/Orchids.md')).toBeDefined();
    });

    it('carry-over move + warmCaches("delta") refits BM25 instead of reloading stale persisted BM25 blob', async () => {
        const s = await makeScenario();
        const body = 'Unique xylophone harmonic overtones measured in reverberation chamber experiments for acoustics.';
        s.vault.write('Notes/Acoustics.md', `# Acoustics\n\n${body}`, 100);
        await s.coldStart();
        await s.settleWarm();

        // Ensure a persisted BM25 blob exists in IDB referencing Notes/Acoustics.md
        const orchAny = s.orch as any;
        await orchAny.cacheManager.persistBm25(orchAny.frameCache.orderedChunks);
        expect(await s.store.getBm25()).not.toBeNull();

        // Move file (pure carry-over, no re-embed)
        s.vault.remove('Notes/Acoustics.md');
        s.vault.write('Lab/Acoustics.md', `# Acoustics\n\n${body}`, 100);

        const res = await s.orch.reindexDelta(['Lab/Acoustics.md'], ['Notes/Acoustics.md'], {
            embed: true,
            explicitDeletes: true,
        });
        expect(res.carriedOver).toBe(1);

        // Wait for fire-and-forget warmCaches('delta') triggered by reindexDelta
        await s.settleWarm();

        const bm25 = orchAny.cacheManager.bm25Cache;
        const frame = orchAny.cacheManager.frameCache;
        const movedRow = frame.orderedChunks.findIndex((c: { note_path: string }) => c.note_path === 'Lab/Acoustics.md');
        expect(movedRow).toBeGreaterThanOrEqual(0);
        expect(frame.orderedChunks.some((c: { note_path: string }) => c.note_path === 'Notes/Acoustics.md')).toBe(false);
        const scores = bm25.getScores('xylophone harmonic overtones');
        expect(scores[movedRow]).toBeGreaterThan(0);

        // Wait for the fire-and-forget persistBm25 write to overwrite the stale blob
        const movedId = frame.orderedChunks[movedRow].chunk_id;
        let blob = await s.store.getBm25();
        const t0 = Date.now();
        while ((!blob || !blob.json.includes(movedId)) && Date.now() - t0 < 2000) {
            await new Promise(r => setTimeout(r, 10));
            blob = await s.store.getBm25();
        }
        expect(blob).not.toBeNull();
        expect(blob!.json).toContain(movedId);
        expect((blob!.stamp as { chunkCount: number }).chunkCount).toBe(frame.orderedChunks.length);
    });

    it('carryOverHydrate flushes carried-over moved chunks to sidecar when sidecar is enabled', async () => {
        const adapter = new MemoryAdapter();
        const vault = new FakeVault();
        const store = new IndexStore();
        await store.open(`scn-sc-${Math.random().toString(36).slice(2)}`, 'seek-test');
        const embedder = fakeEmbedder();
        const app = {
            vault: Object.assign(vault, { adapter }),
            metadataCache: { isUserIgnored: () => false },
        } as unknown as App;
        const logger = { deviceId: 'dev-carry', append: async () => {}, appendError: async () => {} } as never;
        const settings = structuredClone(DEFAULT_SETTINGS);
        const indexDir = '.seek-index';
        setSidecarIndexRole('producer');

        const orch = new SearchOrchestrator(app, store, embedder, logger, settings, null, indexDir);
        const body = 'Submarine fiber optic cable repeater spacing and dispersion compensation techniques.';
        vault.write('Notes/Fiber.md', `# Fiber\n\n${body}`, 100);
        await orch.reindexAll();

        // Move to new folder (pure carry-over — embedAndCommitFiles will NOT run)
        vault.remove('Notes/Fiber.md');
        vault.write('Infra/Fiber.md', `# Fiber\n\n${body}`, 100);

        const res = await orch.reindexDelta(['Infra/Fiber.md'], ['Notes/Fiber.md'], {
            embed: false,
            explicitDeletes: true,
        });
        expect(res.carriedOver).toBe(1);
        expect(res.embedded).toBeNull();

        const movedRec = await store.getFileRecord('Infra/Fiber.md');
        expect(movedRec).not.toBeNull();
        const jsonlPath = `${indexDir}/index.dev-carry.jsonl`;
        expect(await adapter.exists(jsonlPath)).toBe(true);
        const jsonl = await adapter.read(jsonlPath);
        for (const id of movedRec!.chunk_ids) {
            expect(jsonl).toContain(id);
        }

        await orch.awaitWarmCachesIfInFlight();
        orch.dispose();
        void pluginIdentity;
    });

    it('synonymCache excludes tombstoned alias rows when rebuilt in ensureBm25', async () => {
        const s = await makeScenario();
        const store = {
            getBodiesMap: async () => new Map([['c-live', 'body'], ['c-dead', 'body']]),
        } as any;
        const settings = { ...structuredClone(DEFAULT_SETTINGS), synonymExpansion: true };
        const coord = new IndexCoordinator(null, settings);
        coord.bumpGeneration();
        const cm = new CacheManager({
            app: { vault: s.vault, metadataCache: {} } as any,
            store,
            coord,
            embedder: s.embedder,
            settings,
            logger: { append: async () => {}, appendError: async () => {} } as any,
        });

        const liveChunk = {
            chunk_id: 'c-live', note_path: 'Notes/Live.md', title: 'Live', heading_path: [],
            start_line: 1, end_line: 2,
            metadata: { tags: [], aliases: ['LiveAlias'], created: null, modified: null, properties: {} },
        };
        const deadChunk = {
            chunk_id: 'c-dead', note_path: 'Notes/Dead.md', title: 'Dead', heading_path: [],
            start_line: 1, end_line: 2,
            metadata: { tags: [], aliases: ['GhostAlias'], created: null, modified: null, properties: {} },
        };
        cm.frameCache = {
            orderedChunks: [liveChunk, deadChunk],
            orderedIds: ['c-live', 'c-dead'],
            activePacked: new Uint8Array(96),
            bytesPerVec: 48,
            residentInt8: null,
            residentScales: null,
            embDim: 384,
            validRows: [true, false],
            tombstoneCount: 1,
            generation: coord.generation,
        };
        await cm.ensureBm25(cm.frameCache.orderedChunks);
        const mates = cm.synonymCache?.mates;
        const allKeysAndVals = mates ? [...mates.keys(), ...[...mates.values()].flat()].join(' ') : '';
        expect(allKeysAndVals.toLowerCase()).not.toContain('ghostalias');
    });

    it('SearchModal.openAdmitted releases gate, skips telemetry/recents, notifies, and refreshes when file is missing', async () => {
        const noticeSpy = vi.spyOn(Notice.prototype, 'setMessage');
        const emitClick = vi.fn();
        const captureRecent = vi.fn();
        const release = vi.fn();
        const scheduleSearch = vi.fn();

        const modal = Object.create(SeekSearchModal.prototype);
        modal.app = { vault: { getAbstractFileByPath: vi.fn(() => null) } };
        modal.openGate = { release };
        modal.emitClick = emitClick;
        modal.captureRecent = captureRecent;
        modal.closed = false;
        modal.lastQuery = 'missing note';
        modal.scheduleSearch = scheduleSearch;

        const fakeResult = {
            chunk_id: 'c1',
            note_path: 'Notes/Gone.md',
            title: 'Gone',
            heading_path: [],
            start_line: 1,
            end_line: 1,
            content: '',
            score: 1,
            ranking_signals: { dense: 0, bm25: 0, hybrid: 0, recency: 0, title_boost: 0, denseRaw: 0 },
            metadata: { tags: [], aliases: [], created: null, modified: null, properties: {} },
        };

        await modal.openAdmitted(fakeResult, 1, 'same-tab', false);

        expect(release).toHaveBeenCalledTimes(1);
        expect(emitClick).not.toHaveBeenCalled();
        expect(captureRecent).not.toHaveBeenCalled();
        expect(scheduleSearch).toHaveBeenCalledWith('missing note', true);
        noticeSpy.mockRestore();
    });

    it('deleting the last note live succeeds via explicitDeletes while shouldDeferMassDelete keeps boot safety', async () => {
        expect(shouldDeferMassDelete(1, 0, 1)).toBe(true);
        const s = await makeScenario();
        s.vault.write('Notes/Only.md', '# Only\n\nSingle remaining note in the vault long enough to exceed minimum chunk length.', 100);
        await s.coldStart();
        expect(await s.store.listFileRecords()).toHaveLength(1);

        s.vault.remove('Notes/Only.md');
        const res = await s.orch.reindexDelta([], ['Notes/Only.md'], { embed: false, explicitDeletes: true });
        expect(res.deletedPaths).toBe(1);
        expect(await s.store.listFileRecords()).toHaveLength(0);
    });

    it('TelescopePreviewPane shows missing-file copy without caching null, and keeps "No preview" for empty notes', async () => {
        const makeEl = () => {
            const children: Array<{ className: string; textContent: string }> = [];
            return {
                children,
                empty() { children.length = 0; },
                createDiv(opts?: { cls?: string; text?: string }) {
                    const node = {
                        className: opts?.cls ?? '',
                        textContent: opts?.text ?? '',
                        empty() { children.length = 0; },
                        createDiv(inner?: { cls?: string; text?: string }) {
                            const child = { className: inner?.cls ?? '', textContent: inner?.text ?? '' };
                            children.push(child);
                            return child;
                        },
                    };
                    return node;
                },
            };
        };
        const scrollEl = makeEl();
        let response: string | null = null;
        const readNote = vi.fn(async () => response);
        const pane = new TelescopePreviewPane(scrollEl as any, readNote);
        const paintNow = (pane as any).paintNow.bind(pane);

        await paintNow({ notePath: 'Notes/Vanished.md', anchorLine: null, anchorEndLine: null, terms: [], collapseFrontmatter: false, depth: 'standard' });
        expect(scrollEl.children[0]).toEqual({ className: 'seek-preview-empty', textContent: 'Note was moved or deleted' });
        // Missing result (null) must NOT be cached so a recreated note can preview
        response = '';
        await paintNow({ notePath: 'Notes/Vanished.md', anchorLine: null, anchorEndLine: null, terms: [], collapseFrontmatter: false, depth: 'standard' });
        expect(readNote).toHaveBeenCalledTimes(2);
        expect(scrollEl.children[0]).toEqual({ className: 'seek-preview-empty', textContent: 'No preview' });
    });

    it('cold-model basename rename preserves body vector immediately and stays dirty for title-accurate embed', async () => {
        const s = await makeScenario();
        const body = 'Barometric pressure calibration and anemometer mounting guidelines for coastal weather stations.';
        s.vault.write('Notes/OldTitle.md', body, 100);
        await s.coldStart();
        await s.settleWarm();

        // Rename basename while model is cold (embedInput title changes, body unchanged)
        s.vault.remove('Notes/OldTitle.md');
        s.vault.write('Notes/NewCoastalTitle.md', body, 200);
        const embedSpy = vi.spyOn(s.embedder, 'embedBatch');
        (s.embedder as { loaded: boolean }).loaded = false;

        const res = await s.orch.reindexDelta(['Notes/NewCoastalTitle.md'], ['Notes/OldTitle.md'], {
            embed: false,
            explicitDeletes: true,
        });
        expect(embedSpy).not.toHaveBeenCalled();
        expect(res.carriedOver).toBe(1);
        expect(res.committedPaths).toEqual([]); // body-fallback stays uncommitted so catch-up refreshes title vector

        // Provisional record has mtimeMs: 0 and no contentHash -> computeDelta flags it dirty
        const rec = await s.store.getFileRecord('Notes/NewCoastalTitle.md');
        expect(rec).toBeDefined();
        expect(rec!.mtimeMs).toBe(0);
        expect(rec!.contentHash).toBeUndefined();
        const delta = await s.orch.computeDelta();
        expect(delta.dirty).toContain('Notes/NewCoastalTitle.md');

        // Wait for warmCaches('delta') and confirm searchable by new title & body
        await s.settleWarm();
        const orchAny = s.orch as any;
        const frame = orchAny.cacheManager.frameCache;
        const bm25 = orchAny.cacheManager.bm25Cache;
        const newRow = frame.orderedChunks.findIndex((c: { note_path: string }) => c.note_path === 'Notes/NewCoastalTitle.md');
        expect(newRow).toBeGreaterThanOrEqual(0);
        expect(bm25.getScores('NewCoastalTitle')[newRow]).toBeGreaterThan(0);
        expect(bm25.getScores('anemometer calibration')[newRow]).toBeGreaterThan(0);
    });

    it('confirmed offline bulk delete applies after stable MASS_DELETE_CONFIRM_MS window, never on wipeout', async () => {
        const s = await makeScenario();
        const body = 'Routine vault note body long enough to satisfy the minimum chunk size for indexing.';
        for (let i = 0; i < 120; i++) {
            s.vault.write(`Notes/doc${i}.md`, `# Doc ${i}\n\n${body}`, 100);
        }
        await s.coldStart();
        await s.settleWarm();

        // Delete 55 of 120 notes offline (partial gap: 65 live >= 50, deleted=55 >= 50)
        const removed: string[] = [];
        for (let i = 0; i < 55; i++) {
            const p = `Notes/doc${i}.md`;
            s.vault.remove(p);
            removed.push(p);
        }

        const nowSpy = vi.spyOn(Date, 'now');
        try {
            nowSpy.mockReturnValue(1_000_000);
            const first = await s.orch.computeDelta();
            expect(first.deleted).toEqual([]); // deferred on first sighting

            // Still inside confirmation window -> still deferred
            nowSpy.mockReturnValue(1_000_000 + SearchOrchestrator.MASS_DELETE_CONFIRM_MS - 1);
            const mid = await s.orch.computeDelta();
            expect(mid.deleted).toEqual([]);

            // Past confirmation window with identical stable missing set -> confirmed!
            nowSpy.mockReturnValue(1_000_000 + SearchOrchestrator.MASS_DELETE_CONFIRM_MS + 1);
            const second = await s.orch.computeDelta();
            expect(second.deleted).toHaveLength(55);

            // reindexDelta honors the confirmed signature even without explicitDeletes
            const applied = await s.orch.reindexDelta([], second.deleted, { embed: false });
            expect(applied.deletedPaths).toBe(55);
            expect(await s.store.listFileRecords()).toHaveLength(65);

            // Catastrophic wipeout (>=90% gone) must NEVER auto-confirm
            for (let i = 55; i < 118; i++) s.vault.remove(`Notes/doc${i}.md`);
            nowSpy.mockReturnValue(2_000_000);
            expect((await s.orch.computeDelta()).deleted).toEqual([]);
            nowSpy.mockReturnValue(2_000_000 + SearchOrchestrator.MASS_DELETE_CONFIRM_MS * 10);
            expect((await s.orch.computeDelta()).deleted).toEqual([]);
        } finally {
            nowSpy.mockRestore();
        }
    }, 25_000);

    it('tryLoadCrossDeviceBm25 patches missing moved chunks into peer blob and rejects blobs missing >200 chunks', async () => {
        const adapter = new MemoryAdapter();
        const vault = new FakeVault();
        const store = new IndexStore();
        await store.open(`scn-xbm-${Math.random().toString(36).slice(2)}`, 'seek-test');
        const settings = structuredClone(DEFAULT_SETTINGS);
        const indexDir = '.seek-index';
        const peerDev = 'peer-dev-1';
        const expectMeta = expectationFor();
        await writeDeviceMeta(adapter as never, indexDir, {
            ...expectMeta,
            format: SIDECAR_FORMAT,
            deviceId: peerDev,
            lastFullReindex: '2026-12-01T00:00:00Z',
        });

        const baseMeta = {
            embeddingDim: 384,
            lastIndexedAt: '2026-12-01T00:00:00Z',
            schemaVersion: 1,
            modelId: expectMeta.modelId,
            chunkerVersion: expectMeta.chunkerVersion,
            analyzerVersion: ANALYZER_VERSION,
            revision: expectMeta.revision,
            promptVersion: expectMeta.promptVersion,
        };
        await store.setMeta(baseMeta);

        const oldChunk = {
            chunk_id: 'old-1', note_path: 'Notes/Base.md', title: 'Base', heading_path: [],
            start_line: 1, end_line: 2,
            metadata: { tags: [], aliases: [], created: null, modified: null, properties: {} },
        };
        const movedChunk = {
            chunk_id: 'moved-1', note_path: 'Lab/Telemetry.md', title: 'Telemetry', heading_path: [],
            start_line: 1, end_line: 2,
            metadata: { tags: [], aliases: [], created: null, modified: null, properties: {} },
        };

        // Peer blob contains ONLY old-1 (missing moved-1)
        const peerBm = new MultiFieldBM25();
        await peerBm.fitAsync([oldChunk], new Map([['old-1', 'baseline reference notes']]), {
            searchableProperties: settings.searchableProperties,
            headingsField: settings.headingsField || settings.boostedBm25,
        }, async () => {});
        const payload = JSON.stringify({
            json: peerBm.toJSON(),
            stamp: buildBm25Stamp(baseMeta, 1, settings),
        });
        const gz = await gzipString(payload);
        await adapter.writeBinary(bm25PathFor(indexDir, peerDev), gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer);

        const bodyStore = {
            getMeta: () => store.getMeta(),
            getBm25: () => store.getBm25(),
            putBm25: (json: string, stamp: unknown) => store.putBm25(json, stamp),
            getBodiesMap: async (ids: string[]) => {
                const m = new Map<string, string>();
                for (const id of ids) {
                    if (id === 'moved-1') m.set(id, 'unique magnetosphere telemetry calibration');
                    if (id === 'old-1') m.set(id, 'baseline reference notes');
                }
                return m;
            },
        } as any;

        const coord = new IndexCoordinator(indexDir, settings);
        coord.bumpGeneration();
        const cm = new CacheManager({
            app: { vault: Object.assign(vault, { adapter }), metadataCache: {} } as any,
            store: bodyStore,
            coord,
            embedder: fakeEmbedder(),
            settings,
            logger: { deviceId: 'local-dev', append: async () => {}, appendError: async () => {} } as any,
        });

        await cm.tryLoadCrossDeviceBm25([oldChunk, movedChunk]);
        expect(cm.bm25Cache).not.toBeNull();
        const scores = cm.bm25Cache!.getScores('magnetosphere telemetry');
        expect(scores[1]).toBeGreaterThan(0);

        // Allow fire-and-forget persistBm25 to settle before testing rejection case
        await new Promise(r => setTimeout(r, 20));
        cm.bm25Cache = null;
        const hugeOrdered = [oldChunk];
        for (let i = 0; i < 205; i++) {
            hugeOrdered.push({
                ...movedChunk,
                chunk_id: `extra-${i}`,
                note_path: `Lab/Extra${i}.md`,
            });
        }
        await cm.tryLoadCrossDeviceBm25(hugeOrdered);
        expect(cm.bm25Cache).toBeNull();
    });
});
