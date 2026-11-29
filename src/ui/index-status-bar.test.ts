import { describe, it, expect } from 'vitest';
import {
    IndexStatusBar,
    extendIndexPassTotal,
    formatIndexedProgress,
    indexChunksPerSec,
    indexTokensPerSec,
    parseIndexedProgress,
    quantizePercent,
} from './index-status-bar';
import {
    renderIndexStatusCard,
    renderIndexStatusBadge,
    indexWaitCardModel,
    INDEX_STATUS_BADGE_CLS,
    INDEX_STATUS_DOT_CLS,
    INDEX_STATUS_HEALTH,
} from './index-status-card';
import { INDEX_STATUS_COPY, IndexStatusReporter, resolveIndexStatusHelpForMode, type IndexStatusReport } from './index-status-report';
import { formatStableFileFraction, visibleProgressText } from './index-progress-format';
import { buildIndexProgressSnapshot, remainingFromCounts } from './index-progress-snapshot';
import type { IndexStatusHealth, IndexStatusMode } from './index-status-card';

function reportOf(health: IndexStatusHealth, mode?: IndexStatusMode): IndexStatusReport {
    const m = mode ?? health;
    const copy = INDEX_STATUS_COPY[m];
    return {
        mode: m,
        health: m === 'full-reindex' ? 'indexing' : health,
        label: copy.label,
        compact: copy.compact,
        tone: copy.tone,
        help: resolveIndexStatusHelpForMode(m),
        hydrateProgress: null,
        progress: { phase: 'ready', units: null },
        quietCatchUp: false,
        energySaver: false,
    };
}

interface StubEl {
    tagName: string;
    className: string;
    textContent: string;
    max: number;
    value: number;
    children: StubEl[];
    events: Record<string, Array<(e: unknown) => void>>;
    empty(): void;
    createDiv(opts?: { cls?: string; text?: string }): StubEl;
    createSpan(opts?: { cls?: string; text?: string }): StubEl;
    createEl(tag: string, opts?: { cls?: string; text?: string }): StubEl;
    addClass(cls: string): void;
    removeClass(cls: string): void;
    setText(text: string): void;
    setAttr(key: string, value: string): void;
    addEventListener(type: string, fn: unknown): void;
    fire(type: string, e?: unknown): void;
    querySelector(sel: string): StubEl | null;
    querySelectorAll(sel: string): StubEl[];
}

function stubEl(tagName = 'div'): StubEl {
    const el: StubEl = {
        tagName,
        className: '',
        textContent: '',
        max: 1,
        value: 0,
        children: [],
        events: {},
        empty() { el.children = []; el.textContent = ''; },
        createDiv(opts) { return el.createEl('div', opts); },
        createSpan(opts) { return el.createEl('span', opts); },
        createEl(tag, opts) {
            const child = stubEl(tag);
            if (opts?.cls) child.className = opts.cls;
            if (opts?.text) child.textContent = opts.text;
            el.children.push(child);
            return child;
        },
        addClass(cls) { el.className = el.className ? `${el.className} ${cls}` : cls; },
        removeClass(cls) {
            el.className = el.className.split(/\s+/).filter(c => c && c !== cls).join(' ');
        },
        setText(text) { el.textContent = text; },
        setAttr() { /* unused in assertions */ },
        addEventListener(type, fn) {
            (el.events[type] ??= []).push(fn as (e: unknown) => void);
        },
        fire(type, e) {
            for (const fn of el.events[type] ?? []) fn(e);
        },
        querySelector(sel) {
            return el.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
            const out: StubEl[] = [];
            const walk = (n: StubEl) => {
                if (sel.startsWith('.')) {
                    if (n.className.split(/\s+/).includes(sel.slice(1))) out.push(n);
                } else if (n.tagName === sel) {
                    out.push(n);
                }
                for (const c of n.children) walk(c);
            };
            walk(el);
            return out;
        },
    };
    return el;
}

function textOf(el: StubEl): string {
    return [el.textContent, ...el.children.map(textOf)].join(' ');
}

describe('parseIndexedProgress', () => {
    it('reads file and chunk counts', () => {
        expect(parseIndexedProgress('Indexed 12 files · 40 chunks')).toEqual({
            files: 12, chunks: 40, tokens: null,
        });
    });

    it('reads comma-grouped counts and a pause suffix', () => {
        expect(parseIndexedProgress('Indexed 1,234 files · 5,678 chunks — paused while you search…'))
            .toEqual({ files: 1234, chunks: 5678, tokens: null });
    });

    it('allows files without a chunk suffix', () => {
        expect(parseIndexedProgress('Indexed 3 files')).toEqual({ files: 3, chunks: null, tokens: null });
    });

    it('reads padded token counts', () => {
        expect(parseIndexedProgress('Indexed 12 files · 40 chunks · 12,800 tokens'))
            .toEqual({ files: 12, chunks: 40, tokens: 12800 });
    });

    it('returns null for garbage', () => {
        expect(parseIndexedProgress('still working')).toBeNull();
    });

    it('round-trips formatIndexedProgress', () => {
        const msg = formatIndexedProgress(12, 340);
        expect(parseIndexedProgress(msg)).toEqual({ files: 12, chunks: 340, tokens: null });
        const withTok = formatIndexedProgress(12, 340, 12800);
        expect(parseIndexedProgress(withTok)).toEqual({ files: 12, chunks: 340, tokens: 12800 });
    });
});

describe('indexChunksPerSec', () => {
    it('returns zero without chunks or elapsed time', () => {
        expect(indexChunksPerSec(0, 1000)).toBe(0);
        expect(indexChunksPerSec(100, 0)).toBe(0);
    });

    it('computes rolling throughput', () => {
        expect(indexChunksPerSec(100, 10_000)).toBe(10);
    });
});

describe('indexTokensPerSec', () => {
    it('computes padded-token throughput', () => {
        expect(indexTokensPerSec(0, 1000)).toBe(0);
        expect(indexTokensPerSec(12_800, 10_000)).toBe(1280);
    });
});

describe('quantizePercent', () => {
    it('snaps to a 5% grid from files in the current pass', () => {
        expect(quantizePercent(1, 5)).toBe(20);
        expect(quantizePercent(1, 4)).toBe(25);
        expect(quantizePercent(0, 4)).toBe(0);
        expect(quantizePercent(4, 4)).toBe(100);
        expect(quantizePercent(2, 5)).toBe(40);
    });
});

describe('extendIndexPassTotal', () => {
    it('keeps committed progress when new edits enlarge the dirty set', () => {
        expect(extendIndexPassTotal(50, 100, 55)).toBe(105);
        expect(extendIndexPassTotal(50, 100, 50)).toBe(100);
    });

    it('never shrinks the pass total', () => {
        expect(extendIndexPassTotal(80, 100, 15)).toBe(100);
    });
});

describe('IndexStatusBar', () => {
    const hooks = {
        getStats: async () => ({
            files: 12, chunks: 40, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null,
        }),
        getReport: () => reportOf('ok'),
        onOpenSettings: () => {},
        onRecover: () => {},
    };

    it('paints file counts and progress bar without chunk rate on the label', () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, hooks);
        bar.show(5, 'Seek: indexing…');
        bar.updateFromProgress('Indexed 1 files · 10 chunks');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('1/5');
        expect(root.querySelector('.seek-status-bar-chunks')?.className).toContain('is-hidden');
        expect(root.querySelector('progress')?.value).toBe(20);
        bar.updateFromProgress('Indexed 2 files · 25 chunks');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('2/5');
        expect(root.querySelector('.seek-status-bar-chunks')?.className).toContain('is-hidden');
        expect(root.querySelector('progress')?.value).toBe(40);
        expect(bar.jobSpeedView()?.chunksDone).toBe(25);
    });

    it('ignores a progress line aimed at a job the bar no longer shows', () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, hooks);
        bar.show(216, 'Seek: indexing…', { id: 2, kind: 'full' });
        bar.updateFromProgress('Indexed 34 files · 34 chunks · 62081 tokens', 1);
        expect(bar.job()?.done).toBe(0);
        expect(bar.jobSpeedView()?.chunksDone).toBe(0);
        expect(bar.jobSpeedView()?.tokensDone).toBe(0);
        bar.updateFromProgress('Indexed 34 files · 34 chunks · 62081 tokens', 2);
        expect(bar.job()?.done).toBe(34);
        expect(bar.jobSpeedView()?.chunksDone).toBe(34);
        expect(bar.jobSpeedView()?.tokensDone).toBe(62081);
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe(formatStableFileFraction(34, 216));
    });

    it('accepts explicit chunk counts without an Indexed progress line', () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, hooks);
        bar.show(10, 'Seek: indexing 10 notes…');
        bar.update(4, 10, 'Seek: indexing 4 / 10 notes…', undefined, 88);
        expect(bar.jobSpeedView()?.chunksDone).toBe(88);
    });

    it('uses detailed tooltip while a pass is in flight without chunk rate', () => {
        const labels: string[] = [];
        const root = stubEl();
        root.setAttr = (key, value) => { if (key === 'aria-label') labels.push(value); };
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, hooks);
        bar.show(15, 'Seek: indexing 15 notes…');
        bar.updateFromProgress('Indexed 3 files · 12 chunks');
        expect(labels.at(-1)).toMatch(/Seek: Indexing 3 \/ 15 files · 20%/);
        expect(labels.at(-1)).not.toMatch(/ch\/s|chunks/);
    });

    it('returns to idle Seek on hide', () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, hooks);
        bar.show(5, 'Seek: indexing…');
        bar.update(1, 5);
        bar.hide();
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        expect(root.querySelector('.seek-status-bar-chunks')?.className).toContain('is-hidden');
        expect(root.querySelector('progress')?.className).toContain('is-hidden');
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-good');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
    });

    it('running 4-file leftover with energy saver paints quiet glow, not orange 4 / 0/4', () => {
        const report = IndexStatusReporter.compute({
            booting: false,
            hydrating: false,
            goodEnough: true,
            waitingForSidecar: false,
            peerSyncPending: false,
            health: 'healthy',
            reason: null,
            indexing: true,
            catchUpPending: true,
            catchUpRunning: true,
            searchableChunks: 900,
            inventoryFiles: 3000,
            jobKind: 'catchup',
            job: { done: 0, total: 4 },
            energySaver: true,
        });
        const snap = buildIndexProgressSnapshot({
            report,
            job: { done: 0, total: 4, kind: 'catchup' },
            speed: { done: 0, total: 4, chunksDone: 0, tokensDone: 0, elapsedMs: 0, paused: false, kind: 'catchup' },
            inventoryFiles: 3000,
            coverage: { covered: 3000, total: 3000 },
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap, getReport: () => report });
        bar.show(4, 'Seek: indexing…', { id: 1, kind: 'catchup' });
        bar.update(0, 4, undefined, 1);
        expect(report.quietCatchUp).toBe(true);
        expect(snap.phase).toBe('idle');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
        expect(root.querySelector('progress')?.className).toContain('is-hidden');
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-glow');
        expect(root.querySelector('.seek-dot')?.className).not.toContain('seek-dot-paused');
    });

    it('energy-saver held catch-up paints a paused dot, not an orange remaining badge', () => {
        const report = IndexStatusReporter.compute({
            booting: false,
            hydrating: false,
            goodEnough: true,
            waitingForSidecar: false,
            peerSyncPending: false,
            health: 'healthy',
            reason: null,
            indexing: false,
            catchUpPending: true,
            catchUpRunning: false,
            searchableChunks: 900,
            inventoryFiles: 244,
            dirtyQueueSize: 4,
            energySaver: true,
        });
        const snap = buildIndexProgressSnapshot({
            report,
            job: { done: 0, total: 4, kind: 'catchup' },
            speed: null,
            inventoryFiles: 244,
            coverage: { covered: 244, total: 244 },
            dirtyQueueSize: 4,
        });
        const root = stubEl();
        const labels: string[] = [];
        root.setAttr = (key, value) => { if (key === 'aria-label') labels.push(value); };
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap, getReport: () => report });
        bar.hide();
        expect(report.mode).toBe('catch-up-paused');
        expect(snap.phase).toBe('idle');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
        expect(root.querySelector('progress')?.className).toContain('is-hidden');
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-paused');
        expect(labels.join(' ')).toMatch(/Energy saver is holding background catch-up/);
        expect(labels.join(' ')).not.toMatch(/embedding queued/);
    });

    it('does not put an energy-saver glyph on the always-visible chip', () => {
        const snap = buildIndexProgressSnapshot({
            report: { ...reportOf('ok'), energySaver: true },
            job: null,
            speed: null,
            coverage: { covered: 10, total: 10 },
            inventoryFiles: 10,
            inventoryChunks: 20,
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap });
        bar.hide();
        expect(root.querySelector('.seek-energy-saver-glyph')).toBeNull();
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
    });

    it('hides file counts and the progress meter when Ready coverage is complete', () => {
        const snap = buildIndexProgressSnapshot({
            report: reportOf('ok'),
            job: null,
            speed: null,
            coverage: { covered: 3854, total: 3854 },
            inventoryFiles: 3854,
            inventoryChunks: 15456,
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap });
        bar.show(3854, 'Seek: indexing…');
        bar.hide();
        expect(snap.phase).toBe('idle');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        expect(root.querySelector('progress')?.className).toContain('is-hidden');
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-good');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
    });

    it('hides file counts and the progress meter when Ready coverage has a sub-2% gap', () => {
        const snap = buildIndexProgressSnapshot({
            report: reportOf('ok'),
            job: null,
            speed: null,
            coverage: { covered: 4003, total: 4005 },
            inventoryFiles: 4003,
            inventoryChunks: 16000,
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap });
        bar.hide();
        expect(snap.phase).toBe('idle');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        expect(root.querySelector('progress')?.className).toContain('is-hidden');
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-good');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
    });

    it('pre-job catchUpPending with a sub-2% gap paints quiet green glow, not 4,003/4,005', () => {
        const report = IndexStatusReporter.compute({
            booting: false,
            hydrating: false,
            goodEnough: true,
            waitingForSidecar: false,
            peerSyncPending: false,
            health: 'healthy',
            reason: null,
            indexing: false,
            catchUpPending: true,
            searchableChunks: 16000,
            inventoryFiles: 4003,
            indexableNotes: 4005,
            job: null,
        });
        const snap = buildIndexProgressSnapshot({
            report,
            job: null,
            speed: null,
            inventoryFiles: 4003,
            indexableNotes: 4005,
            coverage: { covered: 4003, total: 4005 },
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap, getReport: () => report });
        bar.refreshIdle();
        expect(report.quietCatchUp).toBe(true);
        expect(snap.phase).toBe('idle');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-glow');
    });

    it('keeps coverage counts without a meter when idle Ready is incomplete', () => {
        const snap = buildIndexProgressSnapshot({
            report: reportOf('ok'),
            job: null,
            speed: null,
            coverage: { covered: 3024, total: 3854 },
            inventoryFiles: 3024,
            inventoryChunks: 12000,
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap });
        bar.hide();
        expect(snap.phase).toBe('idle');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('3,024/3,854');
        expect(root.querySelector('progress')?.className).toContain('is-hidden');
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-good');
    });

    it('paints idle from getHealth after the job ends, not the in-flight indexing state', () => {
        let busy = true;
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, {
            ...hooks,
            getReport: () => reportOf(busy ? 'indexing' : 'ok'),
        });
        bar.show(5, 'Seek: indexing…');
        busy = false;
        bar.hide();
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-good');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
    });

    it('refreshIdle repaints chrome when health changes outside a job', () => {
        let health: 'indexing' | 'ok' | 'starting' = 'indexing';
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getReport: () => reportOf(health) });
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent).toBe('…');
        expect(root.querySelector('.seek-dot')).toBeNull();
        health = 'ok';
        bar.refreshIdle();
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-good');
        health = 'starting';
        bar.refreshIdle();
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-pending');
    });

    it('1-file catch-up regression: reporter + snapshot paint green Seek, not 243/244', () => {
        const report = IndexStatusReporter.compute({
            booting: false,
            hydrating: false,
            goodEnough: true,
            waitingForSidecar: false,
            peerSyncPending: false,
            health: 'healthy',
            reason: null,
            indexing: true,
            catchUpPending: false,
            searchableChunks: 900,
            inventoryFiles: 244,
            jobKind: 'catchup',
            job: { done: 0, total: 1 },
            coverage: { covered: 243, total: 244 },
        });
        const snap = buildIndexProgressSnapshot({
            report,
            job: { done: 0, total: 1, kind: 'catchup' },
            speed: { done: 0, total: 1, chunksDone: 0, tokensDone: 0, elapsedMs: 0, paused: false, kind: 'catchup' },
            inventoryFiles: 244,
            coverage: { covered: 243, total: 244 },
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap, getReport: () => report });
        bar.show(1, 'Seek: indexing…', { id: 1, kind: 'catchup' });
        bar.update(0, 1, undefined, 1);
        expect(report.quietCatchUp).toBe(true);
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-glow');
    });

    it('paints green glow Ready without badge or progress for quiet catch-up', () => {
        const report = { ...reportOf('ok'), quietCatchUp: true };
        const snap = buildIndexProgressSnapshot({
            report,
            job: { done: 0, total: 15, kind: 'catchup' },
            speed: { done: 0, total: 15, chunksDone: 0, tokensDone: 0, elapsedMs: 0, paused: false, kind: 'catchup' },
            inventoryFiles: 3000,
            inventoryChunks: 9000,
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap });
        bar.show(15, 'Seek: indexing 15 notes…', { id: 1, kind: 'catchup' });
        bar.update(0, 15, undefined, 1);
        expect(snap.quietCatchUp).toBe(true);
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
        expect(root.querySelector('progress')?.className).toContain('is-hidden');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
        const dot = root.querySelector('.seek-dot');
        expect(dot?.className).toContain('seek-dot-good');
        expect(dot?.className).toContain('seek-dot-glow');
    });

    it('paints descriptive tooltip for yellow Updating catch-up', () => {
        const labels: string[] = [];
        const snap = buildIndexProgressSnapshot({
            report: {
                ...reportOf('updating', 'updating'),
                help: 'Seek is catching up on a larger batch. 0 / 60 files · 0%.',
            },
            job: { done: 0, total: 60, kind: 'catchup' },
            speed: { done: 0, total: 60, chunksDone: 0, tokensDone: 0, elapsedMs: 0, paused: false, kind: 'catchup' },
            inventoryFiles: 3000,
            inventoryChunks: 9000,
        });
        const root = stubEl();
        root.setAttr = (key, value) => { if (key === 'aria-label') labels.push(value); };
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap });
        bar.show(60, 'Seek: indexing 60 notes…', { id: 1, kind: 'catchup' });
        bar.update(0, 60, undefined, 1);
        expect(labels.at(-1)).toMatch(/catching up on a larger batch/i);
        expect(labels.at(-1)).toMatch(/0.*60/);
    });

    it('paints remaining/total on yellow Updating chrome for moderate catch-up', () => {
        const snap = buildIndexProgressSnapshot({
            report: reportOf('updating', 'updating'),
            job: { done: 0, total: 60, kind: 'catchup' },
            speed: { done: 0, total: 60, chunksDone: 0, tokensDone: 0, elapsedMs: 0, paused: false, kind: 'catchup' },
            inventoryFiles: 3000,
            inventoryChunks: 9000,
        });
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getSnapshot: () => snap });
        bar.show(60, 'Seek: indexing 60 notes…', { id: 1, kind: 'catchup' });
        bar.update(0, 60, undefined, 1);
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent).toBe('60');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.className).toContain('seek-index-badge-updating');
        expect(root.querySelector('progress')?.className).not.toContain('is-hidden');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe(formatStableFileFraction(0, 60));
        expect(root.querySelector('.seek-dot')).toBeNull();
    });

    it('paints the orange pending dot while canonical health is Starting', () => {
        let health: 'starting' | 'restoring' | 'ok' = 'starting';
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, { ...hooks, getReport: () => reportOf(health) });
        bar.show(15, 'Seek: indexing 15 notes…');
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-pending');
        health = 'restoring';
        bar.refreshIdle();
        expect(root.querySelector('.seek-dot')?.className).toContain('seek-dot-info');
        health = 'ok';
        bar.updateFromProgress('Indexed 3 files · 12 chunks');
        bar.refreshIdle();
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent).toBe('12');
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe(formatStableFileFraction(3, 15));
    });

    it('clamps done to total and ignores stale job ids', () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, hooks);
        bar.show(10, 'Seek: indexing…', { id: 1, kind: 'catchup' });
        bar.update(12, 10, undefined, 1);
        expect(bar.job()?.done).toBe(10);
        bar.update(3, 10, undefined, 99);
        expect(bar.job()?.done).toBe(10);
        bar.hide(99);
        expect(bar.job()?.total).toBe(10);
        bar.hide(1);
        expect(bar.job()).toBeNull();
    });

    it('pauseElapsed freezes encode time so idle gaps do not dilute throughput', () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, hooks);
        bar.show(100, 'Seek: indexing…');
        bar.update(30, 100, undefined, undefined, 11, 3904);
        expect(bar.jobSpeedView()?.paused).toBe(false);
        bar.pauseElapsed();
        const paused = bar.jobSpeedView();
        expect(paused?.paused).toBe(true);
        const frozen = paused?.elapsedMs ?? -1;
        expect(bar.jobSpeedView()?.elapsedMs).toBe(frozen);
        bar.resumeElapsed();
        expect(bar.jobSpeedView()?.paused).toBe(false);
    });
});

describe('remainingFromCounts', () => {
    it('is total minus done for a live pass', () => {
        expect(remainingFromCounts(0, 15)).toBe(15);
        expect(remainingFromCounts(5, 15)).toBe(10);
        expect(remainingFromCounts(15, 15)).toBe(0);
        expect(remainingFromCounts(0, 0)).toBeNull();
    });
});

describe('indexWaitCardModel', () => {
    const inventory = {
        files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: '2026-08-19T00:05:00',
    };

    it('drops stale inventory on the starting/restoring first paint', () => {
        expect(indexWaitCardModel({ health: 'starting', stats: inventory, job: { done: 0, total: 15 } }))
            .toEqual({ health: 'starting', stats: null, job: null, hydrate: null, progress: null });
        expect(indexWaitCardModel({ health: 'restoring', stats: inventory }))
            .toEqual({ health: 'restoring', stats: null, job: null, hydrate: null, progress: null });
    });

    it('keeps quiet Updating health while still exposing the coordinator job', () => {
        const model = indexWaitCardModel({ health: 'updating', stats: inventory, job: { done: 2, total: 15 } });
        expect(model.health).toBe('updating');
        expect(model.job).toEqual({ done: 2, total: 15 });
    });

    it('keeps the coordinator job as the indexing source of truth', () => {
        const model = indexWaitCardModel({ health: 'indexing', stats: inventory, job: { done: 0, total: 15 } });
        expect(model.health).toBe('indexing');
        expect(model.job).toEqual({ done: 0, total: 15 });
        expect(remainingFromCounts(model.job!.done, model.job!.total)).toBe(15);
        expect(remainingFromCounts(model.job!.done, model.job!.total)).not.toBe(model.stats?.files);
    });

    it('does not remap a Ready report to Indexing just because a leftover job object exists', () => {
        const model = indexWaitCardModel({ health: 'ok', stats: inventory, job: { done: 0, total: 15 } });
        expect(model.health).toBe('ok');
        expect(model.job).toBeNull();
    });
});

describe('renderIndexStatusBadge', () => {
    it('paints a numbered badge for indexing and a dot otherwise', () => {
        const indexing = stubEl();
        renderIndexStatusBadge(indexing as unknown as HTMLElement, { health: 'indexing', remaining: 15 });
        expect(indexing.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent).toBe('15');
        expect(indexing.querySelector(`.${INDEX_STATUS_DOT_CLS}`)).toBeNull();

        const ready = stubEl();
        renderIndexStatusBadge(ready as unknown as HTMLElement, { health: 'ok' });
        expect(ready.querySelector(`.${INDEX_STATUS_DOT_CLS}`)?.className).toContain('seek-dot-good');
        expect(ready.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)).toBeNull();
    });
});

describe('renderIndexStatusCard', () => {
    it('shows inventory metrics and raw pass counts for an active job', () => {
        const root = stubEl();
        renderIndexStatusCard(root as unknown as HTMLElement, {
            health: 'indexing',
            stats: { files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null },
            job: { done: 0, total: 15 },
            percent: 0,
            remaining: 15,
        });
        const blob = textOf(root);
        expect(blob).toContain('15');
        expect(visibleProgressText(blob)).toContain('0 / 15');
        expect(blob).toContain('Indexing');
        expect(blob).not.toMatch(/\b5\b/);
        expect(blob).not.toMatch(/\b18\b/);
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent).toBe('15');
        expect(root.querySelector(`.${INDEX_STATUS_DOT_CLS}`)).toBeNull();
    });

    it('matches the status-bar badge remaining count, not committed inventory', () => {
        const barRoot = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(barRoot as unknown as HTMLElement, {
            getStats: async () => ({
                files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null,
            }),
            getReport: () => reportOf('indexing'),
            onOpenSettings: () => {},
            onRecover: () => {},
        });
        bar.show(15, 'Seek: indexing 15 notes…');
        bar.update(3, 15);

        const cardRoot = stubEl();
        renderIndexStatusCard(cardRoot as unknown as HTMLElement, {
            health: 'indexing',
            stats: { files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null },
            job: bar.job(),
            percent: 20,
            remaining: 12,
        });

        const badge = barRoot.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent;
        const cardBadge = cardRoot.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent;
        expect(badge).toBe('12');
        expect(cardBadge).toBe(badge);
        expect(textOf(cardRoot)).toContain('12 remaining');
        expect(visibleProgressText(textOf(cardRoot))).toContain('3 / 15 · 20%');
        expect(textOf(cardRoot)).not.toContain('5 files');
    });

    it('does not use the deprecated circular indexing dot', () => {
        const root = stubEl();
        renderIndexStatusCard(root as unknown as HTMLElement, {
            health: 'indexing',
            stats: { files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null },
            job: { done: 3, total: 15 },
            percent: 20,
            remaining: 12,
        });
        expect(root.querySelector(`.${INDEX_STATUS_DOT_CLS}`)).toBeNull();
        expect(root.querySelector(`.${INDEX_STATUS_BADGE_CLS}`)?.textContent).toBe('12');
    });

    it('names starting and restoring as distinct from indexing and no-index', () => {
        const start = stubEl();
        renderIndexStatusCard(start as unknown as HTMLElement, {
            health: 'starting',
            stats: { files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null },
        });
        expect(textOf(start)).toContain('Starting up');
        expect(textOf(start)).not.toContain('No index');
        expect(textOf(start)).not.toMatch(/\b5\b/);
        expect(start.querySelector('.seek-dot')?.className).toContain('seek-dot-pending');
        expect(start.querySelectorAll('.seek-status-metric').length).toBe(3);
        expect(textOf(start)).toContain('—');

        const restore = stubEl();
        renderIndexStatusCard(restore as unknown as HTMLElement, {
            health: 'restoring',
            stats: { files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null },
        });
        expect(textOf(restore)).toContain('Restoring');
        expect(textOf(restore)).not.toContain('No index');
        expect(textOf(restore)).not.toMatch(/\b5\b/);
    });

    it('keeps last-updated stamp in the last slot without duration overflow', () => {
        const root = stubEl();
        renderIndexStatusCard(root as unknown as HTMLElement, {
            health: 'ok',
            stats: {
                files: 80,
                chunks: 400,
                lastFullAt: '2026-10-17T13:42:00.000Z',
                lastFullDurationMs: 12_300,
                lastUpdatedAt: '2026-10-17T13:50:00.000Z',
            },
        });
        const last = root.querySelector('.seek-status-last');
        expect(last).not.toBeNull();
        expect(last?.className).toContain('seek-status-last');
        const value = last?.querySelector?.('.seek-status-value')?.textContent ?? last?.children?.[0]?.textContent ?? '';
        expect(value).not.toMatch(/12\.3s/);
        expect(value).not.toMatch(/·/);
        expect(textOf(root)).toMatch(/last full index/);
    });

    it('labels an exclusion-aligning catch-up distinctly from a generic pass', () => {
        const root = stubEl();
        renderIndexStatusCard(root as unknown as HTMLElement, {
            health: 'indexing',
            stats: { files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null },
            job: { kind: 'catchup', done: 2, total: 10, aligningExclusions: true },
            percent: 20,
            remaining: 8,
        });
        const blob = textOf(root);
        expect(blob).toContain('Aligning with exclusions');
        expect(blob).toContain('exclusion pass');
        expect(blob).not.toContain('Indexing…');
    });

    it('renders status help as visible card copy, not tooltip-only', () => {
        const root = stubEl();
        const help = 'Seek is ready. Search uses your local index; catch-up runs quietly in the background when needed.';
        renderIndexStatusCard(root as unknown as HTMLElement, {
            health: 'ok',
            stats: { files: 80, chunks: 400, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: '2026-10-17T13:50:00.000Z' },
            statusHelp: help,
        });
        const helpEl = root.querySelector('.seek-status-help-text');
        expect(helpEl).not.toBeNull();
        expect(helpEl?.textContent).toBe(help);
        expect(textOf(root)).toContain(help);
        expect(root.querySelector('.seek-status-info')).not.toBeNull();
    });
});

describe('INDEX_STATUS_HEALTH locked', () => {
    it('uses compact Locked and bad tone for status bar and settings', () => {
        expect(INDEX_STATUS_HEALTH.locked).toEqual({
            tone: 'bad',
            label: 'Index locked',
            compact: 'Locked',
        });
    });
});

describe('INDEX_STATUS_HEALTH stuck', () => {
    it('uses compact Stuck and bad tone for status bar and settings', () => {
        expect(INDEX_STATUS_HEALTH.stuck).toEqual({
            tone: 'bad',
            label: 'Startup stuck',
            compact: 'Stuck',
        });
    });

    it('hover card offers a one-click Retry when startup is stuck or locked', async () => {
        for (const health of ['stuck', 'locked'] as const) {
            const root = stubEl();
            let recovered = 0;
            const bar = new IndexStatusBar();
            bar.mount(root as unknown as HTMLElement, {
                // Zero inventory: the empty-store remap must NOT hide the recovery row.
                getStats: async () => ({ files: 0, chunks: 0, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null }),
                getReport: () => reportOf(health),
                onOpenSettings: () => {},
                onRecover: () => { recovered += 1; },
            });
            // Drive the real hover path (mouseenter is wired in mount()).
            root.fire('mouseenter');
            await Promise.resolve();
            await Promise.resolve();
            const hover = root.querySelector('.seek-index-hover');
            const btn = root.querySelector('.seek-index-hover-recovery-btn');
            expect(btn?.textContent).toBe('Retry search index');
            const blob = textOf(hover as unknown as StubEl);
            expect(blob).toContain(health === 'locked' ? 'database is locked' : 'taking too long');
            btn?.fire('click', { preventDefault() {}, stopPropagation() {} });
            expect(recovered).toBe(1);
        }
    });

    it('hover card omits the recovery action on a healthy index', async () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, {
            getStats: async () => ({ files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null }),
            getReport: () => reportOf('ok'),
            onOpenSettings: () => {},
            onRecover: () => {},
        });
        root.fire('mouseenter');
        await Promise.resolve();
        await Promise.resolve();
        expect(root.querySelector('.seek-index-hover-recovery-btn')).toBeNull();
    });

    it('hover tooltip shows a battery glyph and Energy saver on', async () => {
        const root = stubEl();
        const bar = new IndexStatusBar();
        bar.mount(root as unknown as HTMLElement, {
            getStats: async () => ({ files: 5, chunks: 18, lastFullAt: null, lastFullDurationMs: null, lastUpdatedAt: null }),
            getReport: () => ({ ...reportOf('ok'), energySaver: true }),
            onOpenSettings: () => {},
            onRecover: () => {},
        });
        expect(root.querySelector('.seek-energy-saver-glyph')).toBeNull();
        root.fire('mouseenter');
        await Promise.resolve();
        await Promise.resolve();
        expect(root.querySelector('.seek-energy-saver-glyph')).not.toBeNull();
        expect(textOf(root.querySelector('.seek-index-hover') as unknown as StubEl)).not.toMatch(/skips GPU/);
        expect(root.querySelector('.seek-status-bar-files')?.textContent).toBe('Seek');
    });
});
