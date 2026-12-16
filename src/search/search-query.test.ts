import { describe, it, expect, vi } from 'vitest';
import { applyBm25Coverage, dedupByPath, SearchQuery } from './search-query';
import { DEFAULT_SETTINGS, type ScoredChunk } from '../types/types';

function scored(
    note_path: string,
    chunk_id: string,
    score: number,
    opts: {
        hybrid?: number;
        dense?: number;
        bm25?: number;
        title_boost?: number;
        heading_path?: string[];
        lexicalOnly?: boolean;
    } = {},
): ScoredChunk {
    const dense = opts.dense ?? 0.8;
    const bm25 = opts.bm25 ?? 0.2;
    const hybrid = opts.hybrid ?? (0.85 * dense + 0.15 * bm25);
    return {
        chunk_id,
        title: note_path.replace(/\.md$/, '').split('/').pop()!,
        content: '',
        note_path,
        heading_path: opts.heading_path ?? [],
        metadata: { tags: [], aliases: [], created: null, modified: null, properties: {} },
        start_line: 1,
        end_line: 10,
        ...(opts.lexicalOnly && { lexicalOnly: true }),
        score,
        ranking_signals: {
            dense,
            bm25,
            hybrid,
            recency: 0,
            title_boost: opts.title_boost ?? 0,
            denseRaw: dense * 2 - 1,
        },
    };
}

describe('applyBm25Coverage', () => {
    it('scales partial-coverage scores by coverage^2 when enabled and preserves raw when disabled', () => {
        const raw = new Float64Array([10, 8, 6]);
        const cov = new Float64Array([1.0, 0.5, 0.25]);
        const applied = applyBm25Coverage(raw, cov, true);
        expect(applied[0]).toBeCloseTo(10, 10);
        expect(applied[1]).toBeCloseTo(2, 10);      // 8 * 0.5^2
        expect(applied[2]).toBeCloseTo(0.375, 10);  // 6 * 0.25^2

        const disabled = applyBm25Coverage(raw, cov, false);
        expect(Array.from(disabled)).toEqual([10, 8, 6]);
    });
});

describe('dedupByPath — note-level multi-chunk aggregation & body-aware chunk selection', () => {
    it('boosts a note whose sibling chunks cover distinct query terms above a single-aspect distractor', () => {
        // Distractor slightly edges out either individual scattered chunk (0.76 vs 0.74),
        // but Note A's two sections cover BOTH query terms (mask 0b01 | 0b10 = 0b11).
        const distractor = scored('Notes/Distractor.md', 'd1', 0.76, { bm25: 0.20, heading_path: ['Only A'] });
        const a1 = scored('Notes/Billing.md', 'a1', 0.74, { bm25: 0.20, heading_path: ['Webhooks'] });
        const a2 = scored('Notes/Billing.md', 'a2', 0.73, { bm25: 0.19, heading_path: ['Retries'] });

        const masks = new Map<string, number>([
            ['d1', 0b01],
            ['a1', 0b01],
            ['a2', 0b10],
        ]);
        const out = dedupByPath([distractor, a1, a2], 2, { chunkTermMasks: masks, totalQueryTerms: 2 });
        expect(out.map(r => r.note_path)).toEqual(['Notes/Billing.md', 'Notes/Distractor.md']);
        expect(out[0].score).toBeGreaterThan(out[1].score);
    });

    it('keeps multi-chunk bonus bounded so many redundant sibling chunks cannot overtake a strong full match', () => {
        const strong = scored('Notes/Exact.md', 'e1', 0.92, { bm25: 0.85, heading_path: ['Exact'] });
        const spamChunks = Array.from({ length: 12 }, (_, i) =>
            scored('Notes/LongNote.md', `l${i}`, 0.78 - i * 0.005, {
                bm25: 0.15,
                heading_path: [`Sec ${i}`],
            }),
        );
        const masks = new Map<string, number>([
            ['e1', 0b11],
            ...spamChunks.map(c => [c.chunk_id, 0b01] as [string, number]),
        ]);
        const out = dedupByPath([strong, ...spamChunks], 2, { chunkTermMasks: masks, totalQueryTerms: 2 });
        expect(out[0].note_path).toBe('Notes/Exact.md');
        expect(out[1].score - spamChunks[0].score).toBeLessThanOrEqual(0.05);
    });

    it('prefers a deeper body chunk with stronger BM25/term evidence over a title-tied intro chunk within close margin', () => {
        // Intro chunk edges out body chunk by 0.015 on dense noise while tying on title_boost,
        // but body chunk has meaningfully stronger body/heading BM25 (0.38 vs 0.10).
        const intro = scored('Notes/Spreedly Billing.md', 'intro', 1.245, {
            dense: 0.86,
            bm25: 0.10,
            title_boost: 0.5,
            heading_path: [],
        });
        const body = scored('Notes/Spreedly Billing.md', 'reconcile', 1.230, {
            dense: 0.80,
            bm25: 0.38,
            title_boost: 0.5,
            heading_path: ['Reconciliation'],
        });

        const out = dedupByPath([intro, body], 5);
        expect(out.length).toBe(1);
        expect(out[0].chunk_id).toBe('reconcile');
        expect(out[0].score).toBeGreaterThanOrEqual(intro.score);
    });

    it('does not let a weak far-behind chunk hijack a decisively higher-scoring section', () => {
        const top = scored('Notes/Guide.md', 'top', 0.92, { dense: 0.96, bm25: 0.20, heading_path: ['Main'] });
        const farBehind = scored('Notes/Guide.md', 'weak', 0.72, { dense: 0.70, bm25: 0.45, heading_path: ['Appendix'] });
        const out = dedupByPath([top, farBehind], 5);
        expect(out[0].chunk_id).toBe('top');
    });
});

describe('SearchQuery.search — cold BM25 during in-flight warmCaches falls back to vault ladder', () => {
    it('returns emitVaultLadder results instead of empty [] when frameCache is present but bm25Cache is still null', async () => {
        // Reproduces the post-reload race: runStartupWarm populated frameCache,
        // warmPromise is still building bm25Cache, so ensureBm25() returns false
        // leaving bm25Cache === null. search() must NOT silently return count=0.
        const fallbackHit = scored('Notes/Billing.md', 'vault:Notes/Billing.md', 0.85, {
            dense: 0,
            bm25: 0.85,
            hybrid: 0.13,
            lexicalOnly: true,
        });
        const emitVaultLadder = vi.fn().mockResolvedValue({
            results: [fallbackHit],
            namePainted: false,
            lexPainted: true,
            nameMatchMs: 1,
            nameHitCount: 0,
            namePartialMs: 0,
            lexPartialMs: 4,
        });
        const frame = {
            orderedChunks: [fallbackHit],
            orderedIds: [fallbackHit.chunk_id],
            activePacked: new Uint8Array(48),
            bytesPerVec: 48,
            residentInt8: null,
            residentScales: null,
            embDim: 384,
            validRows: [true],
            tombstoneCount: 0,
            generation: 1,
        };
        const cacheManager = {
            frameCache: frame,
            bm25Cache: null,
            synonymCache: null,
            peekResidentFrame: () => frame,
            bm25CacheValid: () => false,
            tryLoadPersistedBm25: vi.fn().mockResolvedValue(undefined),
            tryLoadCrossDeviceBm25: vi.fn().mockResolvedValue(undefined),
            ensureBm25: vi.fn().mockResolvedValue(false), // simulates warmPromise in flight
        };
        const sq = new SearchQuery({
            app: { metadataCache: {}, vault: { getMarkdownFiles: () => [] } } as any,
            store: {} as any,
            cacheManager: cacheManager as any,
            coord: { generation: 1, isWriting: () => false } as any,
            embedder: {
                embed: vi.fn().mockResolvedValue({
                    vector: new Float32Array(384),
                    iframeLatencyMs: 1,
                }),
            } as any,
            binaryWorker: {} as any,
            settings: structuredClone(DEFAULT_SETTINGS),
            logger: { append: vi.fn().mockResolvedValue(undefined), appendError: vi.fn().mockResolvedValue(undefined) } as any,
            shouldIndex: () => true,
            delegates: {
                peekResidentFrame: () => frame as any,
                emitVaultLadder,
                appendSearchTelemetry: vi.fn().mockResolvedValue(undefined),
            },
        });

        const { results } = await sq.search('spreedly billing', 5);
        expect(emitVaultLadder).toHaveBeenCalledTimes(1);
        expect(results.length).toBe(1);
        expect(results[0].note_path).toBe('Notes/Billing.md');
    });
});
