import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', async () => {
    const actual = await import('../test-stubs/obsidian');
    class Plugin {}
    class PluginSettingTab {}
    class Setting {}
    class App {}
    return { ...actual, Plugin, PluginSettingTab, Setting, App };
});

import { Platform } from 'obsidian';
import SeekPlugin from '../main';
import { setEnergySaver } from '../embedding/platform';
import { IndexDeltaTracker } from '../index/index-delta-view';
import { bindLiveModel, EMBEDDINGGEMMA_2, ML97_GBQ4 } from '../embedding/model-registry';
import { CHUNKER_VERSION } from '../index/chunker';
import { DB_VERSION } from '../index/index-store';
import type { SeekSettings } from '../types/types';

type SchedulerWindow = typeof globalThis & {
    scheduler?: { yield: () => Promise<void> };
};

interface CatchUpHarness {
    plugin: { runCatchUp(): void };
    yieldResolvers: Array<() => void>;
    computeCalls: () => number;
    reindexCalls: () => number;
    inventoryCalls: () => number;
    maxConcurrentInventory: () => number;
    appendErrorIfCurrent: ReturnType<typeof vi.fn>;
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 12; i++) await Promise.resolve();
}

function makeHarness(hidden: boolean): CatchUpHarness {
    (globalThis as unknown as { activeDocument: { hidden: boolean } }).activeDocument = { hidden };
    const yieldResolvers: Array<() => void> = [];
    (activeWindow as unknown as SchedulerWindow).scheduler = {
        yield: () => new Promise<void>(resolve => yieldResolvers.push(resolve)),
    };

    Platform.isMobile = false;
    Platform.isDesktop = true;

    let computeCalls = 0;
    let reindexCalls = 0;
    let inventoryCalls = 0;
    let activeInventory = 0;
    let maxConcurrentInventory = 0;
    const appendErrorIfCurrent = vi.fn();

    const plugin = Object.create(SeekPlugin.prototype) as Record<string, unknown> & { runCatchUp(): void };
    Object.assign(plugin, {
        catchUpPending: true,
        catchUpRunning: false,
        searchActiveTimestamp: null,
        queryInFlightCount: 0,
        persistCacheRestoredThisBoot: true,
        catchUpJob: null,
        loadGeneration: 1,
        settings: { catchUpBurstMaxFiles: 30 },
        indexInventoryFiles: 0,
        indexableNoteCount: () => 0,
        unloading: false,
        scheduleStartupCatchUp: vi.fn(),
        embedder: { loaded: true },
        // runCatchUp's compute/reindex wrappers touch Settings delta overlay + dirtyQueue.
        // `schedulers` is a prototype getter — set the lazy backing field the getter reads.
        indexDelta: new IndexDeltaTracker(),
        _schedulers: {
            dirtyQueue: new Set<string>(),
            isExclusionAligning: () => false,
        },
        notifyIndexActivityChanged: vi.fn(),
        orchestrator: {
            computeDelta: async () => {
                computeCalls++;
                return { dirty: ['stuck.md'], deleted: [] };
            },
            reindexDelta: async () => {
                reindexCalls++;
                return { embedded: {}, deferredEmbed: 0, committedPaths: [] };
            },
        },
        isSessionWorkCurrent: () => true,
        pushTaskContext: vi.fn(),
        popTaskContext: vi.fn(),
        syncWarmDeferred: vi.fn(),
        syncCatchUpJob: vi.fn(),
        appendErrorIfCurrent,
        finishCatchUpJob: vi.fn(),
        clearExclusionChange: vi.fn(),
        runStartupWarm: vi.fn(),
        indexProgress: { refreshIdle: vi.fn(), pauseElapsed: vi.fn(), resumeElapsed: vi.fn() },
        touchIndexInventory: () => {
            inventoryCalls++;
            activeInventory++;
            maxConcurrentInventory = Math.max(maxConcurrentInventory, activeInventory);
            // Keep the read pending: a self-retry would stack another inventory read
            // on top of it, exactly as the Chromium transaction dump showed.
            return new Promise<void>(() => {});
        },
    });

    return {
        plugin,
        yieldResolvers,
        computeCalls: () => computeCalls,
        reindexCalls: () => reindexCalls,
        inventoryCalls: () => inventoryCalls,
        maxConcurrentInventory: () => maxConcurrentInventory,
        appendErrorIfCurrent,
    };
}

beforeEach(() => {
    let ls: Record<string, string> = {};
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => (k in ls ? ls[k] : null),
        setItem: (k: string, v: string) => { ls[k] = String(v); },
        removeItem: (k: string) => { delete ls[k]; },
        clear: () => { ls = {}; },
    });
});

afterEach(() => {
    delete (globalThis as unknown as { activeDocument?: unknown }).activeDocument;
    delete (activeWindow as unknown as SchedulerWindow).scheduler;
    Platform.isMobile = false;
    Platform.isDesktop = true;
    setEnergySaver(false);
    vi.restoreAllMocks();
});

describe('runCatchUp pending-work scheduling', () => {
    it('waits for an external trigger after a no-progress drain', async () => {
        const h = makeHarness(false);
        h.plugin.runCatchUp();
        await flushMicrotasks();

        expect(h.appendErrorIfCurrent).not.toHaveBeenCalled();
        expect(h.computeCalls()).toBe(1);
        expect(h.reindexCalls()).toBe(1);
        expect(h.inventoryCalls()).toBe(1);

        // Current production queues another run through CompositorPacer. Let that
        // continuation fire if it exists; hardened code must not have queued it.
        h.yieldResolvers.shift()?.();
        await flushMicrotasks();

        expect.soft(h.computeCalls()).toBe(1);
        expect.soft(h.reindexCalls()).toBe(1);
        expect.soft(h.inventoryCalls()).toBe(1);
        expect.soft(h.maxConcurrentInventory()).toBe(1);
    });

    it('drains while desktop is hidden instead of treating visibility as a mobile pause', async () => {
        const h = makeHarness(true);
        h.plugin.runCatchUp();
        await flushMicrotasks();

        expect(h.appendErrorIfCurrent).not.toHaveBeenCalled();
        expect(h.computeCalls()).toBe(1);
        expect(h.reindexCalls()).toBe(1);
        expect(h.inventoryCalls()).toBe(1);
    });

    it('does not drain while hidden when energy saver is on', async () => {
        setEnergySaver(true);
        try {
            const h = makeHarness(true);
            h.plugin.runCatchUp();
            await flushMicrotasks();
            expect(h.computeCalls()).toBe(0);
            expect(h.reindexCalls()).toBe(0);
        } finally {
            setEnergySaver(false);
        }
    });
});

describe('applyPostBootIndexScheduling coverage resume', () => {
    function bootHarness(over: Record<string, unknown> = {}) {
        Platform.isMobile = false;
        Platform.isDesktop = true;
        const scheduleIndexBuild = vi.fn();
        const plugin = Object.create(SeekPlugin.prototype) as Record<string, unknown> & {
            applyPostBootIndexScheduling(): void;
        };
        Object.assign(plugin, {
            unloading: false,
            waitingForSidecar: false,
            sidecarHydrating: false,
            indexBootDecisionPending: false,
            indexDropRecovering: false,
            settings: { sidecarEnabled: false },
            indexInventoryChunks: 450,
            indexInventoryFiles: 123,
            catchUpPending: false,
            catchUpRunning: false,
            fullReindexInFlight: false,
            indexProgressWalk: { snapshot: () => null, clear() {} },
            indexableNoteCount: () => 4864,
            scheduleIndexBuild,
            refreshIndexStatusBar: vi.fn(),
            ...over,
        });
        Object.defineProperty(plugin, 'isIndexing', { configurable: true, get: () => false });
        return { plugin, scheduleIndexBuild };
    }

    it('schedules catch-up when FileRecords cover only a slice of the vault', () => {
        const h = bootHarness();
        h.plugin.applyPostBootIndexScheduling();
        expect(h.scheduleIndexBuild).toHaveBeenCalledWith('catchup');
    });

    it('does not stack catch-up while hydrate is still in flight', () => {
        const h = bootHarness({ sidecarHydrating: true });
        h.plugin.applyPostBootIndexScheduling();
        expect(h.scheduleIndexBuild).not.toHaveBeenCalled();
    });

    it('aborts leftover 1/1 hydrate then schedules catch-up', () => {
        const abortInflightSessionWork = vi.fn(function (this: Record<string, unknown>) {
            this.sidecarHydrating = false;
            this.indexProgressWalk = { snapshot: () => null, clear() {} };
        });
        const h = bootHarness({
            sidecarHydrating: true,
            indexProgressWalk: { snapshot: () => ({ done: 1, total: 1 }), clear() {} },
            abortInflightSessionWork,
        });
        h.plugin.applyPostBootIndexScheduling();
        expect(abortInflightSessionWork).toHaveBeenCalledWith('stale-hydrate');
        expect(h.scheduleIndexBuild).toHaveBeenCalledWith('catchup');
    });

    it('stands down and clears boot decision when degradedReason is version on a non-empty index (Trap 4)', () => {
        const refreshIndexStatusBar = vi.fn();
        const h = bootHarness({
            degradedReason: 'version',
            indexBootDecisionPending: true,
            refreshIndexStatusBar,
        });
        h.plugin.applyPostBootIndexScheduling();
        expect(h.scheduleIndexBuild).not.toHaveBeenCalled();
        expect(h.plugin.indexBootDecisionPending).toBe(false);
        expect(refreshIndexStatusBar).toHaveBeenCalledTimes(1);
    });
});

describe('EmbeddingGemma 2 promptVersion upgrade drift & standalone reindex guards (Traps 2c, 3b, 6)', () => {
    afterEach(() => {
        bindLiveModel({ embeddingModelKey: ML97_GBQ4.key } as SeekSettings);
    });

    it('warnOnModelIndexDrift flags promptVersion 1 → 2 mismatch even when modelId matches (Trap 2c)', async () => {
        bindLiveModel({ embeddingModelKey: EMBEDDINGGEMMA_2.key } as SeekSettings);
        const appendError = vi.fn().mockResolvedValue(undefined);
        const plugin = Object.create(SeekPlugin.prototype) as Record<string, unknown> & {
            warnOnModelIndexDrift(): Promise<void>;
        };
        Object.assign(plugin, {
            modelDriftWarned: false,
            indexHealth: 'healthy',
            degradedReason: null,
            embedder: { modelId: EMBEDDINGGEMMA_2.repo },
            store: {
                getMeta: async () => ({
                    embeddingDim: 768,
                    lastIndexedAt: '2026-10-10T00:00:00Z',
                    schemaVersion: DB_VERSION,
                    modelId: EMBEDDINGGEMMA_2.repo,
                    revision: EMBEDDINGGEMMA_2.revision,
                    chunkerVersion: CHUNKER_VERSION,
                    // promptVersion omitted → 1 vs live 2
                }),
            },
            logger: { appendError },
        });

        await plugin.warnOnModelIndexDrift();
        expect(plugin.modelDriftWarned).toBe(true);
        expect(plugin.indexHealth).toBe('degraded');
        expect(plugin.degradedReason).toBe('version');
        expect(appendError).toHaveBeenCalledWith('model-index-drift', expect.any(Error));
        const err = appendError.mock.calls[0][1] as Error;
        expect(err.message).toContain('pv=1');
        expect(err.message).toContain('pv=2');
    });

    it('allows user-confirmed full reindex on a standalone version-stale desktop even when fleet resolved consumer (Trap 3b)', () => {
        Platform.isMobile = false;
        Platform.isDesktop = true;
        const plugin = Object.create(SeekPlugin.prototype) as Record<string, unknown> & {
            canOverrideFleetForVersionStaleReindex(
                fleet: { roleSetting: string; matchingPeerPresent: boolean; anyPeerPresent: boolean },
                skipConfirm: boolean,
            ): boolean;
        };
        Object.assign(plugin, { degradedReason: 'version' });

        const standalone = { roleSetting: 'auto', matchingPeerPresent: false, anyPeerPresent: false };
        // User-confirmed standalone desktop version-stale recovery is allowed.
        expect(plugin.canOverrideFleetForVersionStaleReindex(standalone, false)).toBe(true);
        // Automatic cold-build (skipConfirm: true) still respects consumer lock.
        expect(plugin.canOverrideFleetForVersionStaleReindex(standalone, true)).toBe(false);
        // Any peer present or explicit consumer setting still respects fleet lock.
        expect(plugin.canOverrideFleetForVersionStaleReindex({ ...standalone, anyPeerPresent: true }, false)).toBe(false);
        expect(plugin.canOverrideFleetForVersionStaleReindex({ ...standalone, roleSetting: 'consumer' }, false)).toBe(false);
        // Mobile never overrides.
        Platform.isMobile = true;
        expect(plugin.canOverrideFleetForVersionStaleReindex(standalone, false)).toBe(false);
    });
});
