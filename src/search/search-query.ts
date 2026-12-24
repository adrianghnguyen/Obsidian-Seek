/**
 * @file search-query.ts
 * @module SearchQuery
 *
 * ## Responsibilities
 * Query execution engine and retrieval pipeline coordinator for Seek:
 * - Multi-stage hybrid search (`search`):
 *   - **Stage 0 (Fast Path / Ladder)**: `emitVaultLadder`, `vaultFilterBrowse`, and `topByRecency`
 *     deliver instant (<5ms) results for empty queries, filter browsing, or recency sorts.
 *   - **Stage 1 (Coarse Retrieval)**: Runs 1-bit Hamming distance scoring via Web Worker
 *     (`BinaryScorerWorker`) and BM25 lexical scoring in parallel.
 *   - **Candidate Pooling**: Merges candidates using dynamic pool sizing (`poolCaps`) based on query
 *     complexity and lexical confidence.
 *   - **Stage 2 (Dense Reranking)**: Calculates int8 quantized dot products or dequantized cosine
 *     similarity against top candidates.
 *   - **Stage 3 (TM2C2 Fusion)**: Normalizes, boosts, and combines dense, lexical, recency, and name
 *     match signals into final scored results (`ScoredChunk[]`).
 * - **Progressive UI Updates**: Emits intermediate Stage 1 results via `onPartial` to allow instant UI
 *   rendering while Stage 2 reranking completes asynchronously.
 * - **Lexical-Only Retrieval (`searchLexicalOnly`)**: Bypasses vector embedding completely for fast
 *   keyword matching or when the embedder is inactive.
 *
 * ## Order Dependencies & Lifecycle
 * - **Dependency tier**: Retrieval & Query Pipeline Layer. Instantiated inside `SearchOrchestrator`.
 * - **Prerequisites & Dependencies**:
 *   - `CacheManager`: Provides the query-time `ResidentFrame`, `MultiFieldBM25`, and binary vector index.
 *   - `LocalEmbedder`: Generates query vectors in the background iframe worker.
 *   - `BinaryScorerWorker`: Offloads SIMD/bit-parallel Hamming distance computation to a dedicated worker.
 *   - `IndexStore`: Fetches chunk bodies and metadata for top-ranked candidate chunks.
 * - **Execution Pipeline Sequence**:
 *   1. `parseQuery` parses query terms and filters (e.g. tag:, path:, date:).
 *   2. Empty queries immediately bypass embedding and route to `emitVaultLadder`.
 *   3. Non-empty queries trigger `cacheMgr.ensureFrame()` to guarantee cache availability.
 *   4. Lexical BM25 search and Query Vector Embedding execute concurrently.
 *   5. Hamming distance scoring executes over `activePacked` sign vectors in the worker.
 *   6. Top candidates are pooled, optionally firing `onPartial` for early UI paint.
 *   7. Top candidates undergo cosine reranking and fusion scoring.
 * - **Concurrency Invariants**:
 *   - Search operations are strictly **read-only** and never acquire the exclusive write mutex.
 *   - Search yields periodically via `cheapYield()` to avoid starving the main thread compositor.
 */

import type { App } from 'obsidian';
import { TFile } from 'obsidian';
import type {
    ChunkMeta,
    ScoredChunk,
    SearchEntry,
    SearchPartial,
    QueryFilters,
    FilterContext,
    SeekSettings,
} from '../types/types';
import {
    MultiFieldBM25,
    PREFIX_LAST_TOKEN,
    FUZZY_BY_LENGTH,
    BM25_COVERAGE_POW,
} from './bm25';
import { bm25fParamsFrom, type Bm25fKnobs } from './bm25f';
import { resolveBm25FieldBoosts } from './bm25-boosts';
import { matchPhrases, SYNONYM_WEIGHT } from './synonyms';
import { rank, cosineScores, DEFAULT_RANKING_CONFIG } from './ranker';
import { browseOrder, recencyDate } from './fusion';
import { collectNameHits, shouldEarlyPaint } from '../render/name-match';
import {
    buildVaultLexIndex,
    vaultFileSignature,
    vaultFileToMeta,
    type FileCacheLite,
    type VaultLexIndex,
} from './vault-lex';
import { IndexStore } from '../index/index-store';
import { LocalEmbedder } from '../embedding/embedder';
import { SeekLogger } from '../diagnostics/logger';
import { seekPerf } from '../diagnostics/perf-console';
import { selectTopNIndices } from './select';
import { topNIndices } from '../embedding/binary';
import { poolCaps, POOL_FLOORS } from './pool';
import { BinaryScorerWorker, binaryCandidatesAsync } from '../embedding/binary-scorer';
import { dequantizeInt8 } from '../embedding/quant';
import { calibratedConfidence } from './dense-stats';
import { IndexCoordinator } from '../index/index-coordinator';
import { cheapYield } from '../index/pacer';
import { parseQuery, compileMatcher, excludedNotePaths } from './query-parser';
import {
    parseTextSearchMode,
    bodyMatchesTextMode,
    literalPassageTerms,
    type TextSearchMode,
} from './text-search-mode';
import { makeSnippet, snippetPlainText, SNIPPET_PREVIEW_LIMITS } from '../render/snippet';
import { buildPassageTerms, type PassageTerm } from '../render/passage';
import { pickDisplayChunk, DISPLAY_POOL_DEPTH } from './display-chunk';
import { enumerateNumberPropertyNames } from './prop-types';
import { cleanDenseText } from './dense-clean';
import {
    alignCandidate,
    buildSelectionMask,
    type ResidentFrame,
} from './frame-utils';
import { frameBm25Coherent } from './coherence';
import { CacheManager } from './cache-manager';

export interface RecencyOverride {
    epsilon?: number;
    halfLifeDays?: number;
}

export interface ExperimentOverride {
    synonymsV2?: boolean;
    bm25f?: boolean;
    bm25fKnobs?: Partial<Bm25fKnobs>;
}

export interface SearchQueryOptions {
    recencyOverride?: RecencyOverride;
    onPartial?: (partial: SearchPartial) => void | Promise<void>;
    signal?: AbortSignal;
    expOverride?: ExperimentOverride;
    [key: string]: unknown;
}

export interface DedupByPathOptions {
    /** Per-chunk bitmask of matched distinct query terms (from MultiFieldBM25). */
    chunkTermMasks?: ReadonlyMap<string, number>;
    /** Total indexed distinct query terms (denominator for cross-chunk coverage). */
    totalQueryTerms?: number;
}

const MAX_TERM_AGG_BONUS = 0.08;
const MAX_SIBLING_CORROB_BONUS = 0.025;
const MAX_MULTI_CHUNK_BONUS = 0.09;
const BODY_SELECT_MARGIN = 0.06;
const BODY_BM25_DELTA = 0.03;

function popcount32(x: number): number {
    let n = x >>> 0;
    let c = 0;
    while (n !== 0) {
        n &= n - 1;
        c++;
    }
    return c;
}

export function applyBm25Coverage(
    scores: Float64Array,
    coverage: Float64Array,
    enabled: boolean,
): Float64Array {
    if (!enabled) return scores;
    const out = new Float64Array(scores.length);
    for (let i = 0; i < scores.length; i++) {
        out[i] = scores[i] * Math.pow(coverage[i], BM25_COVERAGE_POW);
    }
    return out;
}

export function dedupByPath(
    rankedPool: ScoredChunk[],
    topK: number,
    opts?: DedupByPathOptions,
): ScoredChunk[] {
    if (rankedPool.length === 0 || topK <= 0) return [];

    // Group pooled chunks by note_path while preserving ranked order within each note.
    const groups = new Map<string, ScoredChunk[]>();
    for (const r of rankedPool) {
        let g = groups.get(r.note_path);
        if (!g) {
            g = [];
            groups.set(r.note_path, g);
        }
        g.push(r);
    }

    const masks = opts?.chunkTermMasks;
    const totalTerms = opts?.totalQueryTerms ?? 0;
    const entries: Array<{ chunk: ScoredChunk; noteScore: number; origIdx: number }> = [];
    let origIdx = 0;

    for (const group of groups.values()) {
        const best = group[0];
        let bonus = 0;

        if (group.length > 1) {
            // (a1) Cross-chunk distinct-term coverage bonus: when sibling chunks
            // of the same note together match more query terms than any single
            // chunk alone, partially offset the per-chunk coverage^2 scatter tax.
            if (masks && totalTerms > 1) {
                let unionMask = 0;
                let maxSingleCount = 0;
                for (const c of group) {
                    const m = masks.get(c.chunk_id) ?? 0;
                    unionMask |= m;
                    const cnt = popcount32(m);
                    if (cnt > maxSingleCount) maxSingleCount = cnt;
                }
                const unionCount = popcount32(unionMask);
                if (unionCount > maxSingleCount) {
                    const extraCov = Math.min(1, (unionCount - maxSingleCount) / totalTerms);
                    bonus += Math.min(MAX_TERM_AGG_BONUS, 0.12 * extraCov);
                }
            }

            // (a2) Bounded sibling corroboration across distinct heading sections
            // (hybrid-bearing queries only — exact-text search has hybrid=0).
            const bestHybrid = best.ranking_signals.hybrid;
            if (bestHybrid > 0) {
                const seenSections = new Set<string>([(best.heading_path ?? []).join('\x1e')]);
                let corrob = 0;
                let k = 0;
                for (let i = 1; i < group.length && k < 3; i++) {
                    const c = group[i];
                    if (c.lexicalOnly) continue;
                    const secKey = (c.heading_path ?? []).join('\x1e');
                    if (seenSections.has(secKey)) continue;
                    if (c.ranking_signals.hybrid < 0.65 * bestHybrid) continue;
                    seenSections.add(secKey);
                    corrob += 0.015 * Math.pow(0.5, k);
                    k++;
                }
                bonus += Math.min(MAX_SIBLING_CORROB_BONUS, corrob);
            }

            if (bonus > MAX_MULTI_CHUNK_BONUS) bonus = MAX_MULTI_CHUNK_BONUS;
        }

        // (b) Body-aware representative chunk selection: within a narrow margin
        // of the note's top chunk, prefer a non-lexicalOnly chunk with stronger
        // body/heading lexical evidence (since title/aliases/tags/properties are
        // identical across chunks of the same note, higher BM25 or more matched
        // terms proves stronger chunk-specific section context).
        let rep = best;
        let repMaskCount = masks ? popcount32(masks.get(rep.chunk_id) ?? 0) : 0;
        if (group.length > 1) {
            for (let i = 1; i < group.length; i++) {
                const c = group[i];
                if (best.score - c.score > BODY_SELECT_MARGIN) break;
                if (c.lexicalOnly) continue;
                const cMaskCount = masks ? popcount32(masks.get(c.chunk_id) ?? 0) : 0;
                const betterThanLexOnly = Boolean(rep.lexicalOnly) && !c.lexicalOnly;
                const strictlyMoreTerms = masks !== undefined && cMaskCount > repMaskCount;
                const strongerBodyBm25 = cMaskCount >= repMaskCount
                    && c.ranking_signals.bm25 > rep.ranking_signals.bm25 + BODY_BM25_DELTA;
                if (betterThanLexOnly || strictlyMoreTerms || strongerBodyBm25) {
                    rep = c;
                    repMaskCount = cMaskCount;
                }
            }
        }

        const noteScore = Math.max(best.score, rep.score) + bonus;
        const chosen = bonus > 0 || rep !== best ? { ...rep, score: noteScore } : rep;
        entries.push({ chunk: chosen, noteScore, origIdx: origIdx++ });
    }

    entries.sort((a, b) => b.noteScore - a.noteScore || a.origIdx - b.origIdx);
    return entries.slice(0, topK).map(e => e.chunk);
}

export function topKByScore(scores: Float64Array, chunks: ChunkMeta[], k: number): Array<{ chunk_id: string; score: number }> {
    const indices = Array.from({ length: scores.length }, (_, i) => i);
    indices.sort((a, b) => scores[b] - scores[a]);
    return indices.slice(0, k).map(i => ({ chunk_id: chunks[i].chunk_id, score: scores[i] }));
}

export interface SearchQueryDelegates {
    getBinaryWorker?: () => BinaryScorerWorker;
    peekResidentFrame?: () => ResidentFrame | null;
    topByRecency?: (chunks: ChunkMeta[], k: number, mask?: boolean[] | null) => number[];
    appendSearchTelemetry?: (entry: SearchEntry) => Promise<void>;
    emitVaultLadder?: (
        cleanedQuery: string,
        topK: number,
        onPartial: ((partial: SearchPartial) => void | Promise<void>) | undefined,
        signal: AbortSignal | undefined,
        t0: number,
    ) => Promise<{
        results: ScoredChunk[];
        namePainted: boolean;
        lexPainted: boolean;
        nameMatchMs: number;
        nameHitCount: number;
        namePartialMs: number;
        lexPartialMs: number;
    }>;
    vaultFilterBrowse?: (
        filters: QueryFilters,
        filterCtx: FilterContext,
        topK: number,
        signal?: AbortSignal,
    ) => Promise<ScoredChunk[]>;
    hydrateBodies?: (results: ScoredChunk[]) => Promise<void>;
}

export interface SearchQueryDeps {
    app: App;
    store: IndexStore;
    cacheManager: CacheManager;
    coord: IndexCoordinator;
    embedder: LocalEmbedder;
    binaryWorker: BinaryScorerWorker;
    settings: SeekSettings;
    logger: SeekLogger;
    shouldIndex: (path: string) => boolean;
    onCoherenceDrift?: (where: string) => void;
    delegates?: SearchQueryDelegates;
}

export class SearchQuery {
    readonly app: App;
    readonly store: IndexStore;
    readonly cacheManager: CacheManager;
    readonly coord: IndexCoordinator;
    readonly embedder: LocalEmbedder;
    readonly binaryWorker: BinaryScorerWorker;
    readonly settings: SeekSettings;
    readonly logger: SeekLogger;
    readonly shouldIndex: (path: string) => boolean;
    readonly onCoherenceDrift?: (where: string) => void;
    delegates?: SearchQueryDelegates;

    vaultLex: VaultLexIndex | null = null;
    vaultLexPromise: Promise<VaultLexIndex> | null = null;

    constructor(deps: SearchQueryDeps) {
        this.app = deps.app;
        this.store = deps.store;
        this.cacheManager = deps.cacheManager;
        this.coord = deps.coord;
        this.embedder = deps.embedder;
        this.binaryWorker = deps.binaryWorker;
        this.settings = deps.settings;
        this.logger = deps.logger;
        this.shouldIndex = deps.shouldIndex;
        this.onCoherenceDrift = deps.onCoherenceDrift;
        this.delegates = deps.delegates;
    }

    buildFilterContext(recencyOverride?: RecencyOverride): FilterContext {
        const epsilon = recencyOverride?.epsilon ?? this.settings.recencyEpsilon;
        const recencyOn = epsilon > 0;
        return {
            dateField: recencyOn
                ? { key: this.settings.recencyKey, createdProp: this.settings.createdProp }
                : null,
            numericKeys: enumerateNumberPropertyNames(this.app),
        };
    }

    vaultFileCache(file: TFile): FileCacheLite | null {
        try {
            const cache = this.app.metadataCache as { getFileCache?: (f: TFile) => FileCacheLite | null };
            return cache.getFileCache?.(file) ?? null;
        } catch {
            return null;
        }
    }

    async ensureVaultLex(signal?: AbortSignal): Promise<VaultLexIndex | null> {
        const files = this.app.vault.getMarkdownFiles().filter(f => this.shouldIndex(f.path));
        if (files.length === 0) return null;
        const sig = vaultFileSignature(files);
        if (this.vaultLex && this.vaultLex.signature === sig) return this.vaultLex;
        if (this.vaultLexPromise) {
            try { return await this.vaultLexPromise; } catch { return this.vaultLex; }
        }
        const work = buildVaultLexIndex(
            files,
            f => this.vaultFileCache(f),
            f => this.app.vault.cachedRead(f),
            {
                searchableProperties: this.settings.searchableProperties,
                headingsField: this.settings.headingsField || this.settings.boostedBm25,
                yieldFn: cheapYield,
                signal,
            },
        );
        this.vaultLexPromise = work;
        try {
            const built = await work;
            if (built.signature === vaultFileSignature(
                this.app.vault.getMarkdownFiles().filter(f => this.shouldIndex(f.path)),
            )) {
                this.vaultLex = built;
            }
            return built;
        } catch (e) {
            if (e instanceof Error && e.name === 'AbortError') throw e;
            console.warn('[seek] vault lexical index failed', e);
            return null;
        } finally {
            if (this.vaultLexPromise === work) this.vaultLexPromise = null;
        }
    }

    async fillVaultSnippets(
        results: ScoredChunk[],
        bodies: ReadonlyMap<string, string> | null,
        cleanedQuery: string,
        signal?: AbortSignal,
        idfOf: (term: string) => number = () => 0,
    ): Promise<void> {
        const snippetChars = SNIPPET_PREVIEW_LIMITS[this.settings.snippetPreview].chars;
        const passageTerms = buildPassageTerms(cleanedQuery, idfOf);
        for (const r of results) {
            if (signal?.aborted) {
                throw Object.assign(new Error('Query superseded'), { name: 'AbortError', code: 'ABORTED' });
            }
            let body = bodies?.get(r.chunk_id) ?? '';
            if (!body) {
                const file = this.app.vault.getAbstractFileByPath(r.note_path);
                if (file instanceof TFile) {
                    try { body = await this.app.vault.cachedRead(file); } catch { body = ''; }
                }
            }
            r.content = body;
            r.snippet = makeSnippet(body, passageTerms, snippetChars);
        }
    }

    async emitVaultLadder(
        cleanedQuery: string,
        topK: number,
        onPartial: ((partial: SearchPartial) => void | Promise<void>) | undefined,
        signal: AbortSignal | undefined,
        t0: number,
    ): Promise<{
        results: ScoredChunk[];
        namePainted: boolean;
        lexPainted: boolean;
        nameMatchMs: number;
        nameHitCount: number;
        namePartialMs: number;
        lexPartialMs: number;
    }> {
        const empty = {
            results: [] as ScoredChunk[],
            namePainted: false, lexPainted: false,
            nameMatchMs: 0, nameHitCount: 0, namePartialMs: 0, lexPartialMs: 0,
        };
        if (!cleanedQuery.trim()) return empty;
        const throwIfAborted = (): void => {
            if (signal?.aborted) {
                throw Object.assign(new Error('Query superseded'), { name: 'AbortError', code: 'ABORTED' });
            }
        };

        const files = this.app.vault.getMarkdownFiles().filter(f => this.shouldIndex(f.path));
        const nameChunks: ChunkMeta[] = files.map(f => vaultFileToMeta(f, this.vaultFileCache(f)));
        const nameStart = performance.now();
        const nameHits = collectNameHits(nameChunks, cleanedQuery);
        const nameMatchMs = performance.now() - nameStart;
        let namePainted = false;
        let namePartialMs = 0;
        let results: ScoredChunk[] = [];
        if (shouldEarlyPaint(nameHits)) {
            const titleBoost = this.settings.navTitleBoost;
            const early = nameHits.slice(0, topK).map(h => {
                const c = nameChunks[h.index];
                return {
                    ...c,
                    title: c.note_path.split('/').pop()?.replace(/\.md$/i, '') ?? c.title,
                    content: '',
                    score: h.score,
                    ranking_signals: {
                        dense: 0, bm25: 0, hybrid: 0, recency: 0,
                        title_boost: titleBoost * h.score,
                        denseRaw: 0,
                    },
                    lexicalOnly: true as const,
                };
            });
            await this.fillVaultSnippets(early, this.vaultLex?.bodies ?? null, cleanedQuery, signal);
            throwIfAborted();
            namePartialMs = performance.now() - t0;
            namePainted = true;
            results = early;
            if (onPartial) {
                await onPartial({
                    results: early,
                    source: 'name',
                    nameHitCount: nameHits.length,
                    cleanedQuery,
                });
                throwIfAborted();
                await cheapYield();
                throwIfAborted();
            }
        }

        const lexStart = performance.now();
        const lex = await this.ensureVaultLex(signal);
        throwIfAborted();
        let lexPainted = false;
        if (lex) {
            const bfParams = this.settings.bm25f ? bm25fParamsFrom({}) : undefined;
            const { scores: bm25Scores, coverage: bm25Coverage, bound: bm25Bound, matchedTermMask: bm25Masks, totalTerms: bm25TotalTerms } = lex.bm25.getScoresWithCoverage(cleanedQuery, {
                boosts: this.bm25FieldBoosts(),
                ...(bfParams && { bm25f: bfParams }),
                fuzzy: this.settings.fuzzyEnabled ? FUZZY_BY_LENGTH : false,
                prefix: this.settings.prefixLastToken ? PREFIX_LAST_TOKEN : false,
            });
            const effectiveBm25 = applyBm25Coverage(bm25Scores, bm25Coverage, this.settings.bm25Coverage);
            const caps = poolCaps(lex.chunks.length);
            const bm25TopIdx = topNIndices(effectiveBm25, caps.bm25, null);
            const recencyTopIdx = (this.delegates?.topByRecency ?? this.topByRecency.bind(this))(lex.chunks, caps.recency, null);
            const lexUnion = new Set<number>();
            for (const i of bm25TopIdx) lexUnion.add(i);
            for (const i of recencyTopIdx) lexUnion.add(i);
            if (lexUnion.size > 0) {
                const lexIndices = Array.from(lexUnion);
                const lexChunks = lexIndices.map(i => lex.chunks[i]);
                const lexBm25 = lexIndices.map(i => effectiveBm25[i]);
                const lexMasks = new Map<string, number>();
                for (const i of lexIndices) lexMasks.set(lex.chunks[i].chunk_id, bm25Masks[i]);
                const zeroDense = new Float64Array(lexIndices.length);
                const lexRankConfig = {
                    ...DEFAULT_RANKING_CONFIG,
                    alpha: this.settings.denseWeight,
                    titleBoost: this.settings.navTitleBoost,
                    recencyEpsilon: this.settings.recencyEpsilon,
                    recencyHalfLifeDays: this.settings.recencyHalfLifeDays,
                    recencyKey: this.settings.recencyKey,
                    createdProp: this.settings.createdProp,
                };
                const { results: lexRanked } = rank(
                    lexChunks, zeroDense, new Float64Array(lexBm25),
                    cleanedQuery, Math.min(caps.binary + caps.bm25 + caps.recency, lexIndices.length),
                    lexRankConfig, bm25Bound,
                );
                for (const r of lexRanked) r.lexicalOnly = true;
                const lexResults = dedupByPath(lexRanked, topK, {
                    chunkTermMasks: lexMasks,
                    totalQueryTerms: bm25TotalTerms,
                });
                if (lexResults.length > 0) {
                    await this.fillVaultSnippets(
                        lexResults,
                        lex.bodies,
                        cleanedQuery,
                        signal,
                        t => lex.bm25.termDocFraction(t),
                    );
                    throwIfAborted();
                    lexPainted = true;
                    if (namePainted && results.length > 0) {
                        const seen = new Set(results.map(r => r.note_path));
                        const merged = [...results];
                        for (const r of lexResults) {
                            if (seen.has(r.note_path)) continue;
                            seen.add(r.note_path);
                            merged.push(r);
                        }
                        results = merged.slice(0, topK);
                    } else {
                        results = lexResults;
                    }
                    if (onPartial) {
                        await onPartial({ results: lexResults, source: 'lexical', cleanedQuery });
                        throwIfAborted();
                    }
                }
            }
        }
        return {
            results,
            namePainted,
            lexPainted,
            nameMatchMs,
            nameHitCount: nameHits.length,
            namePartialMs,
            lexPartialMs: performance.now() - lexStart,
        };
    }

    async vaultFilterBrowse(
        filters: QueryFilters,
        filterCtx: FilterContext,
        topK: number,
        signal?: AbortSignal,
    ): Promise<ScoredChunk[]> {
        const files = this.app.vault.getMarkdownFiles().filter(f => this.shouldIndex(f.path));
        const matcher = compileMatcher(filters, filterCtx);
        const metas = files.map(f => vaultFileToMeta(f, this.vaultFileCache(f)));
        const matched = matcher ? metas.filter(c => matcher(c)) : metas;
        const seenPaths = new Set<string>();
        const results: ScoredChunk[] = [];
        for (const c of browseOrder(matched, this.settings.recencyKey, this.settings.createdProp)) {
            if (seenPaths.has(c.note_path)) continue;
            seenPaths.add(c.note_path);
            results.push({
                ...c,
                content: '',
                score: 0,
                ranking_signals: { dense: 0, bm25: 0, hybrid: 0, recency: 0, title_boost: 0, denseRaw: 0 },
                lexicalOnly: true,
            });
            if (results.length >= topK) break;
        }
        await this.fillVaultSnippets(results, this.vaultLex?.bodies ?? null, '', signal);
        return results;
    }

    async hydrateBodies(results: ScoredChunk[]): Promise<void> {
        if (results.length === 0) return;
        const bodies = await this.store.getBodiesByIds(results.map(r => r.chunk_id));
        for (let i = 0; i < results.length; i++) results[i].content = bodies[i] ?? '';
    }

    topByRecency(chunks: ChunkMeta[], k: number, mask?: boolean[] | null): number[] {
        const n = chunks.length;
        const dates = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            if (mask && !mask[i]) { dates[i] = NaN; continue; }
            const raw = recencyDate(chunks[i], this.settings.recencyKey, this.settings.createdProp);
            const t = raw ? Date.parse(raw) : NaN;
            dates[i] = Number.isFinite(t) ? t : NaN;
        }
        return selectTopNIndices(n, k, i => dates[i], i => !Number.isNaN(dates[i]));
    }

    async appendSearchTelemetry(entry: SearchEntry): Promise<void> {
        seekPerf.recordSearch(entry);
        await this.logger.append(entry);
    }

    emptySearchEntry(
        query: string,
        cleanedQuery: string,
        filters: QueryFilters | null,
        topK: number,
        searchId: string,
        idbReadMs: number,
        totalMs: number,
    ): SearchEntry {
        return {
            type: 'search',
            timestamp: new Date().toISOString(),
            query, topK,
            cleanedQuery, filters,
            idbReadMs: parseFloat(idbReadMs.toFixed(2)),
            binaryMs: 0,
            selectFetchMs: 0,
            alignMs: 0,
            queryEmbedMs: 0, iframeEmbedMs: 0,
            cosineMs: 0,
            bm25Ms: 0, bm25CacheHit: false,
            fusionMs: 0, snippetMs: 0,
            totalMs: parseFloat(totalMs.toFixed(2)),
            totalChunks: 0,
            binaryTopN: POOL_FLOORS.binary,
            bm25TopM: POOL_FLOORS.bm25,
            recencyTopK: POOL_FLOORS.recency,
            binaryCount: 0, bm25Count: 0, recencyCount: 0,
            candidateUnionSize: 0,
            binaryCacheHit: false,
            rawDenseTop5: [], rawBm25Top5: [], fusedTop50: [],
            nameMatchMs: 0, nameHitCount: 0, nameEarlyPainted: false, namePartialMs: 0,
            lexPartialMs: 0, lexPartialFired: false,
            alpha: this.settings.denseWeight,
            recencyWeight: this.settings.recencyEpsilon,
            recencyKey: this.settings.recencyKey,
            searchId,
        };
    }

    bm25FieldBoosts(): Record<string, number> {
        return resolveBm25FieldBoosts(this.settings);
    }

    private createLiveNoteChecker(): (notePath: string) => boolean {
        const getFile = this.app?.vault?.getAbstractFileByPath;
        if (typeof getFile !== 'function') return () => true;
        const cache = new Map<string, boolean>();
        return (notePath: string): boolean => {
            const cached = cache.get(notePath);
            if (cached !== undefined) return cached;
            const live = getFile.call(this.app.vault, notePath) instanceof TFile;
            cache.set(notePath, live);
            return live;
        };
    }

    private async runExactTextSearch(
        query: string,
        cleanedQuery: string,
        filters: QueryFilters | null,
        textMode: TextSearchMode,
        topK: number,
        filterCtx: FilterContext,
        recencyOverride: RecencyOverride | undefined,
        onPartial: ((partial: SearchPartial) => void | Promise<void>) | undefined,
        signal: AbortSignal | undefined,
        searchId: string,
        t0: number,
    ): Promise<{ results: ScoredChunk[]; entry: SearchEntry }> {
        const throwIfAborted = (): void => {
            if (signal?.aborted) {
                throw Object.assign(new Error('Query superseded'), { name: 'AbortError', code: 'ABORTED' });
            }
        };
        const runAppendSearchTelemetry = this.delegates?.appendSearchTelemetry ?? this.appendSearchTelemetry.bind(this);

        const peekFrame = this.delegates?.peekResidentFrame ?? this.cacheManager.peekResidentFrame.bind(this.cacheManager);
        const frame = peekFrame();
        let orderedChunks: ChunkMeta[];
        let orderedIds: string[];
        if (frame) {
            orderedChunks = frame.orderedChunks;
            orderedIds = frame.orderedIds;
        } else {
            orderedChunks = await this.store.listAllMeta();
            orderedIds = orderedChunks.map(c => c.chunk_id);
        }
        throwIfAborted();

        const matcher = filters ? compileMatcher(filters, filterCtx) : null;
        const validRows = frame?.validRows ?? orderedChunks.map(() => true);
        const tombstoneCount = frame?.tombstoneCount ?? 0;
        let mask = buildSelectionMask(orderedChunks, validRows, tombstoneCount, matcher);

        if (filters?.exclude && filters.exclude.length > 0) {
            const bodyMap = await this.store.getBodiesMap(orderedIds);
            throwIfAborted();
            const excludedNotes = excludedNotePaths(orderedChunks, filters.exclude, id => bodyMap.get(id));
            if (excludedNotes.size > 0) {
                if (!mask) mask = new Array<boolean>(orderedChunks.length).fill(true);
                for (let i = 0; i < orderedChunks.length; i++) {
                    if (mask[i] && excludedNotes.has(orderedChunks[i].note_path ?? '')) mask[i] = false;
                }
            }
        }

        const recencyKey = this.settings.recencyKey;
        const createdProp = this.settings.createdProp;
        const epsilon = recencyOverride?.epsilon ?? this.settings.recencyEpsilon;
        const halfLife = recencyOverride?.halfLifeDays ?? this.settings.recencyHalfLifeDays;

        const scored: ScoredChunk[] = [];
        const isLive = this.createLiveNoteChecker();
        const BODY_BATCH = 120;
        for (let batchStart = 0; batchStart < orderedChunks.length; batchStart += BODY_BATCH) {
            throwIfAborted();
            const batchEnd = Math.min(batchStart + BODY_BATCH, orderedChunks.length);
            const batchIds: string[] = [];
            const batchIdx: number[] = [];
            for (let i = batchStart; i < batchEnd; i++) {
                if (mask && !mask[i]) continue;
                if (!isLive(orderedChunks[i]!.note_path)) continue;
                batchIds.push(orderedIds[i]!);
                batchIdx.push(i);
            }
            if (batchIds.length === 0) continue;
            const bodies = await this.store.getBodiesMap(batchIds);
            throwIfAborted();
            await cheapYield();
            for (let j = 0; j < batchIdx.length; j++) {
                const i = batchIdx[j]!;
                const body = bodies.get(batchIds[j]!) ?? '';
                if (!bodyMatchesTextMode(body, textMode)) continue;
                const c = orderedChunks[i]!;
                const raw = recencyDate(c, recencyKey, createdProp);
                const t = raw ? Date.parse(raw) : NaN;
                let recency = 0;
                if (epsilon > 0 && Number.isFinite(t)) {
                    const ageDays = (Date.now() - t) / (86400 * 1000);
                    recency = epsilon * Math.pow(0.5, ageDays / halfLife);
                }
                scored.push({
                    ...c,
                    content: body,
                    score: 1 + recency,
                    ranking_signals: {
                        dense: 0,
                        bm25: 0,
                        hybrid: 0,
                        recency,
                        title_boost: 0,
                        denseRaw: 0,
                    },
                    lexicalOnly: true,
                });
            }
        }

        scored.sort((a, b) => b.score - a.score);
        const results = dedupByPath(scored, topK);

        const snippetChars = SNIPPET_PREVIEW_LIMITS[this.settings.snippetPreview].chars;
        const passageTerms = literalPassageTerms(textMode);
        for (const r of results) {
            r.snippet = makeSnippet(r.content, passageTerms, snippetChars);
        }

        if (onPartial && results.length > 0) {
            await onPartial({ results, source: 'exact', cleanedQuery });
            throwIfAborted();
        }

        const totalMs = performance.now() - t0;
        const entry = this.emptySearchEntry(query, cleanedQuery, filters, topK, searchId, 0, totalMs);
        entry.totalChunks = orderedChunks.length;
        entry.candidateUnionSize = scored.length;
        entry.textSearchKind = textMode.kind;
        throwIfAborted();
        await runAppendSearchTelemetry(entry);
        return { results, entry };
    }

    async searchLexicalOnly(
        query: string,
        topK = 10,
        onPartial?: (partial: SearchPartial) => void | Promise<void>,
        signal?: AbortSignal,
    ): Promise<{ results: ScoredChunk[] }> {
        const throwIfAborted = (): void => {
            if (signal?.aborted) {
                throw Object.assign(new Error('Query superseded'), { name: 'AbortError', code: 'ABORTED' });
            }
        };
        throwIfAborted();
        const t0 = performance.now();
        const filterCtx = this.buildFilterContext();
        const { cleanedQuery, filters } = parseQuery(query, filterCtx);
        if (!cleanedQuery.trim()) return { results: [] };
        const { mode: textMode } = parseTextSearchMode(cleanedQuery);
        if (textMode.regexInvalid) return { results: [] };
        if (textMode.kind !== 'hybrid') {
            const searchId = `${Date.now()}-lex`;
            const out = await this.runExactTextSearch(
                query, cleanedQuery, filters, textMode, topK, filterCtx,
                undefined, onPartial, signal, searchId, performance.now(),
            );
            return { results: out.results };
        }

        const emitLadder = this.delegates?.emitVaultLadder ?? this.emitVaultLadder.bind(this);
        const vault = await emitLadder(cleanedQuery, topK, onPartial, signal, t0);
        throwIfAborted();
        return { results: vault.results };
    }

    async search(
        query: string,
        topK = 10,
        recencyOverride?: RecencyOverride,
        onPartial?: (partial: SearchPartial) => void | Promise<void>,
        signal?: AbortSignal,
        expOverride?: ExperimentOverride,
    ): Promise<{ results: ScoredChunk[]; entry: SearchEntry }> {
        const throwIfAborted = (): void => {
            if (signal?.aborted) {
                throw Object.assign(new Error('Query superseded'), { name: 'AbortError', code: 'ABORTED' });
            }
        };
        throwIfAborted();
        const t0 = performance.now();
        const searchId = `${Date.now()}-${query.slice(0, 20)}`;

        const filterCtx = this.buildFilterContext(recencyOverride);
        const { cleanedQuery, filters } = parseQuery(query, filterCtx);
        const { mode: textMode } = parseTextSearchMode(cleanedQuery);

        if (textMode.regexInvalid) {
            const entry = this.emptySearchEntry(query, cleanedQuery, filters, topK, searchId, 0, performance.now() - t0);
            entry.textSearchKind = 'regex';
            entry.textSearchRegexInvalid = true;
            throwIfAborted();
            await (this.delegates?.appendSearchTelemetry ?? this.appendSearchTelemetry.bind(this))(entry);
            return { results: [], entry };
        }

        if (textMode.kind !== 'hybrid' && cleanedQuery.trim()) {
            return this.runExactTextSearch(
                query, cleanedQuery, filters, textMode, topK, filterCtx,
                recencyOverride, onPartial, signal, searchId, t0,
            );
        }

        const peekFrame = this.delegates?.peekResidentFrame ?? this.cacheManager.peekResidentFrame.bind(this.cacheManager);
        const emitLadder = this.delegates?.emitVaultLadder ?? this.emitVaultLadder.bind(this);
        const runVaultFilterBrowse = this.delegates?.vaultFilterBrowse ?? this.vaultFilterBrowse.bind(this);
        const runAppendSearchTelemetry = this.delegates?.appendSearchTelemetry ?? this.appendSearchTelemetry.bind(this);
        const runHydrateBodies = this.delegates?.hydrateBodies ?? this.hydrateBodies.bind(this);
        const runTopByRecency = this.delegates?.topByRecency ?? this.topByRecency.bind(this);

        let vault = {
            results: [] as ScoredChunk[],
            namePainted: false, lexPainted: false,
            nameMatchMs: 0, nameHitCount: 0, namePartialMs: 0, lexPartialMs: 0,
        };
        if (!peekFrame()) {
            if (cleanedQuery.trim()) {
                vault = await emitLadder(cleanedQuery, topK, onPartial, signal, t0);
            } else if (filters) {
                vault.results = await runVaultFilterBrowse(filters, filterCtx, topK, signal);
            }
            throwIfAborted();
            const entry = this.emptySearchEntry(
                query, cleanedQuery, filters, topK, searchId, 0, performance.now() - t0,
            );
            entry.nameMatchMs = parseFloat(vault.nameMatchMs.toFixed(2));
            entry.nameHitCount = vault.nameHitCount;
            entry.nameEarlyPainted = vault.namePainted;
            entry.namePartialMs = parseFloat(vault.namePartialMs.toFixed(2));
            entry.lexPartialFired = vault.lexPainted;
            entry.lexPartialMs = parseFloat(vault.lexPartialMs.toFixed(2));
            throwIfAborted();
            await runAppendSearchTelemetry(entry);
            return { results: vault.results, entry };
        }

        const idbStart = performance.now();
        const frameWasCached = !!(this.cacheManager.frameCache && this.cacheManager.frameCache.generation === this.coord.generation);
        const frame = peekFrame();
        const idbReadMs = performance.now() - idbStart;
        throwIfAborted();
        const binaryCacheHitFlag = frameWasCached;

        if (!frame) {
            if (vault.results.length === 0 && cleanedQuery.trim()) {
                vault = await emitLadder(cleanedQuery, topK, onPartial, signal, t0);
                throwIfAborted();
            } else if (vault.results.length === 0 && filters) {
                vault.results = await runVaultFilterBrowse(filters, filterCtx, topK, signal);
            }
            const entry: SearchEntry = this.emptySearchEntry(query, cleanedQuery, filters, topK, searchId, idbReadMs, performance.now() - t0);
            entry.nameMatchMs = parseFloat(vault.nameMatchMs.toFixed(2));
            entry.nameHitCount = vault.nameHitCount;
            entry.nameEarlyPainted = vault.namePainted;
            entry.namePartialMs = parseFloat(vault.namePartialMs.toFixed(2));
            entry.lexPartialFired = vault.lexPainted;
            entry.lexPartialMs = parseFloat(vault.lexPartialMs.toFixed(2));
            throwIfAborted();
            await runAppendSearchTelemetry(entry);
            return { results: vault.results, entry };
        }

        const orderedChunks = frame.orderedChunks;
        const orderedIds = frame.orderedIds;
        const activePacked = frame.activePacked;
        const bytesPerVec = frame.bytesPerVec;
        const residentInt8 = frame.residentInt8;
        const residentScales = frame.residentScales;
        const embDim = frame.embDim;
        const frameGen = frame.generation;

        const liveN = orderedChunks.length - frame.tombstoneCount;
        const caps = poolCaps(liveN);
        const isLive = this.createLiveNoteChecker();

        const matcher = filters ? compileMatcher(filters, filterCtx) : null;
        let mask = buildSelectionMask(orderedChunks, frame.validRows, frame.tombstoneCount, matcher);

        if (filters?.exclude && filters.exclude.length > 0) {
            const bodyMap = await this.store.getBodiesMap(orderedIds);
            throwIfAborted();
            const excludedNotes = excludedNotePaths(orderedChunks, filters.exclude, id => bodyMap.get(id));
            if (excludedNotes.size > 0) {
                if (!mask) mask = new Array<boolean>(orderedChunks.length).fill(true);
                for (let i = 0; i < orderedChunks.length; i++) {
                    if (mask[i] && excludedNotes.has(orderedChunks[i].note_path ?? '')) {
                        mask[i] = false;
                    }
                }
            }
        }

        if (cleanedQuery === '') {
            const matchedChunks: ChunkMeta[] = [];
            for (let i = 0; i < orderedChunks.length; i++) {
                if (!mask || mask[i]) matchedChunks.push(orderedChunks[i]);
            }
            const seenPaths = new Set<string>();
            const results: ScoredChunk[] = [];
            for (const c of browseOrder(matchedChunks, this.settings.recencyKey, this.settings.createdProp)) {
                if (!isLive(c.note_path)) continue;
                if (seenPaths.has(c.note_path)) continue;
                seenPaths.add(c.note_path);
                results.push({
                    ...c,
                    content: '',
                    score: 0,
                    ranking_signals: { dense: 0, bm25: 0, hybrid: 0, recency: 0, title_boost: 0, denseRaw: 0 },
                });
                if (results.length >= topK) break;
            }
            await runHydrateBodies(results);
            throwIfAborted();
            const snippetChars = SNIPPET_PREVIEW_LIMITS[this.settings.snippetPreview].chars;
            for (const r of results) r.snippet = makeSnippet(r.content, [], snippetChars);
            const entry = this.emptySearchEntry(query, cleanedQuery, filters, topK, searchId, idbReadMs, performance.now() - t0);
            entry.totalChunks = orderedChunks.length;
            entry.candidateUnionSize = matchedChunks.length;
            entry.recencyCount = matchedChunks.length;
            throwIfAborted();
            await runAppendSearchTelemetry(entry);
            return { results, entry };
        }

        const qStart = performance.now();
        type EmbedOk = { ok: true; vector: Float32Array; iframeLatencyMs: number; queryEmbedMs: number; embedRoute: 'worker' | 'iframe' };
        type EmbedFail = { ok: false; reason: 'nonfinite' | 'dim'; dim: number; iframeLatencyMs: number; queryEmbedMs: number; embedRoute: 'worker' | 'iframe' };
        let binaryStart = 0;
        let binaryPromise: Promise<number[]> | null = null;
        const embedPromise: Promise<EmbedOk | EmbedFail> = this.embedder.embed(cleanDenseText(cleanedQuery), signal).then(embedded => {
            const queryEmbedMs = performance.now() - qStart;
            const queryVec = embedded.vector;
            const embedRoute = embedded.embedRoute ?? 'iframe';
            if (!queryVec.every(Number.isFinite)) {
                return { ok: false, reason: 'nonfinite' as const, dim: queryVec.length, iframeLatencyMs: embedded.iframeLatencyMs, queryEmbedMs, embedRoute };
            }
            if (bytesPerVec !== ((queryVec.length + 7) >> 3)) {
                return { ok: false, reason: 'dim' as const, dim: queryVec.length, iframeLatencyMs: embedded.iframeLatencyMs, queryEmbedMs, embedRoute };
            }
            binaryStart = performance.now();
            const worker = this.delegates?.getBinaryWorker ? this.delegates.getBinaryWorker() : this.binaryWorker;
            binaryPromise = binaryCandidatesAsync(
                worker, frameGen, queryVec, activePacked,
                orderedChunks.length, bytesPerVec, caps.binary, mask ?? null,
            );
            return { ok: true, vector: queryVec, iframeLatencyMs: embedded.iframeLatencyMs, queryEmbedMs, embedRoute: embedded.embedRoute ?? 'iframe' };
        });
        void embedPromise.catch(() => {});

        const nameStart = performance.now();
        const nameHits = collectNameHits(orderedChunks, cleanedQuery, mask)
            .filter(h => isLive(orderedChunks[h.index].note_path));
        const nameMatchMs = performance.now() - nameStart;
        let nameEarlyPainted = false;
        let namePartialMs = 0;
        if (onPartial && shouldEarlyPaint(nameHits)) {
            const titleBoost = this.settings.navTitleBoost;
            const early: ScoredChunk[] = nameHits.slice(0, topK).map(h => {
                const c = orderedChunks[h.index];
                return {
                    ...c,
                    content: '',
                    score: h.score,
                    ranking_signals: {
                        dense: 0, bm25: 0, hybrid: 0, recency: 0,
                        title_boost: titleBoost * h.score,
                        denseRaw: 0,
                    },
                    lexicalOnly: true,
                };
            });
            await runHydrateBodies(early);
            throwIfAborted();
            const snippetChars = SNIPPET_PREVIEW_LIMITS[this.settings.snippetPreview].chars;
            const passageTerms = buildPassageTerms(cleanedQuery, () => 0);
            for (const r of early) r.snippet = makeSnippet(r.content, passageTerms, snippetChars);
            namePartialMs = performance.now() - t0;
            nameEarlyPainted = true;
            await onPartial({
                results: early,
                source: 'name',
                nameHitCount: nameHits.length,
                cleanedQuery,
            });
            throwIfAborted();
            await cheapYield();
            throwIfAborted();
        }

        const bm25Start = performance.now();
        if (!this.cacheManager.bm25CacheValid(orderedChunks)) {
            if (!(this.cacheManager.bm25Cache && this.coord.isWriting())) {
                await this.cacheManager.tryLoadPersistedBm25(orderedChunks);
                throwIfAborted();
                if (!this.cacheManager.bm25CacheValid(orderedChunks)) {
                    await this.cacheManager.tryLoadCrossDeviceBm25(orderedChunks);
                    throwIfAborted();
                }
            }
        }
        const bm25CacheHit = await this.cacheManager.ensureBm25(orderedChunks);
        throwIfAborted();
        if (!this.cacheManager.bm25Cache) {
            if (cleanedQuery.trim()) {
                vault = await emitLadder(cleanedQuery, topK, onPartial, signal, t0);
                throwIfAborted();
            } else if (filters) {
                vault.results = await runVaultFilterBrowse(filters, filterCtx, topK, signal);
                throwIfAborted();
            }
            const entry = this.emptySearchEntry(query, cleanedQuery, filters, topK, searchId, idbReadMs, performance.now() - t0);
            entry.nameMatchMs = parseFloat(vault.nameMatchMs.toFixed(2));
            entry.nameHitCount = vault.nameHitCount;
            entry.nameEarlyPainted = vault.namePainted;
            entry.namePartialMs = parseFloat(vault.namePartialMs.toFixed(2));
            entry.lexPartialFired = vault.lexPainted;
            entry.lexPartialMs = parseFloat(vault.lexPartialMs.toFixed(2));
            throwIfAborted();
            await runAppendSearchTelemetry(entry);
            return { results: vault.results, entry };
        }
        if (this.cacheManager.bm25Cache && !frameBm25Coherent(frame, this.cacheManager.bm25Cache)) {
            this.onCoherenceDrift?.('search');
            const entry = this.emptySearchEntry(query, cleanedQuery, filters, topK, searchId, idbReadMs, performance.now() - t0);
            throwIfAborted();
            await runAppendSearchTelemetry(entry);
            return { results: [], entry };
        }
        const synEnabled = this.settings.synonymExpansion;
        const synV2 = expOverride?.synonymsV2 ?? this.settings.synonymsV2;
        const useBm25f = expOverride?.bm25f ?? this.settings.bm25f;
        const bfParams = useBm25f ? bm25fParamsFrom({ ...expOverride?.bm25fKnobs }) : undefined;
        const phraseCache = synV2 ? (this.cacheManager.ensurePhraseCache?.() ?? null) : null;
        const phraseMates = phraseCache ? matchPhrases(cleanedQuery, phraseCache) : [];
        const synMatesMap = synEnabled && this.cacheManager.synonymCache ? this.cacheManager.synonymCache.mates : null;
        const {
            scores: bm25Scores,
            coverage: bm25Coverage,
            bound: bm25Bound,
            matchedTermMask: bm25Masks,
            totalTerms: bm25TotalTerms,
        } = this.cacheManager.bm25Cache!.getScoresWithCoverage(cleanedQuery, {
            boosts: this.bm25FieldBoosts(),
            ...(bfParams && { bm25f: bfParams }),
            fuzzy: this.settings.fuzzyEnabled ? FUZZY_BY_LENGTH : false,
            prefix: this.settings.prefixLastToken ? PREFIX_LAST_TOKEN : false,
            ...(((synMatesMap && synMatesMap.size > 0) || phraseMates.length > 0) && {
                synonyms: {
                    map: synMatesMap ?? new Map<string, string[]>(),
                    weight: SYNONYM_WEIGHT,
                    ...(phraseMates.length > 0 && { phraseMates }),
                },
            }),
        });
        const applyCoverage = this.settings.bm25Coverage;
        const effectiveBm25 = applyBm25Coverage(bm25Scores, bm25Coverage, applyCoverage);
        const bm25TopIdx = topNIndices(effectiveBm25, caps.bm25, mask);
        const bm25Ms = performance.now() - bm25Start;

        const recencyTopIdx = runTopByRecency(orderedChunks, caps.recency, mask);

        let lexPartialFired = false;
        const lexPartialMsStart = performance.now();
        if (onPartial) {
            const lexRankConfig = {
                ...DEFAULT_RANKING_CONFIG,
                alpha: this.settings.denseWeight,
                titleBoost: this.settings.navTitleBoost,
                recencyEpsilon: recencyOverride?.epsilon ?? this.settings.recencyEpsilon,
                recencyHalfLifeDays: recencyOverride?.halfLifeDays ?? this.settings.recencyHalfLifeDays,
                recencyKey: this.settings.recencyKey,
                createdProp: this.settings.createdProp,
                ...(this.settings.fuzzyEnabled && this.cacheManager.bm25Cache && {
                    titleFuzzy: (tok: string) => {
                        const cache = this.cacheManager.bm25Cache;
                        if (!cache || cache.hasIndexedTerm(tok)) return 0;
                        return FUZZY_BY_LENGTH(tok) || 0;
                    },
                }),
            };
            const lexUnion = new Set<number>();
            for (const i of bm25TopIdx) lexUnion.add(i);
            for (const i of recencyTopIdx) lexUnion.add(i);
            if (lexUnion.size > 0) {
                const lexIndices = Array.from(lexUnion);
                const lexChunks = lexIndices.map(i => orderedChunks[i]);
                const lexBm25 = lexIndices.map(i => effectiveBm25[i]);
                const lexMasks = new Map<string, number>();
                for (const i of lexIndices) lexMasks.set(orderedChunks[i].chunk_id, bm25Masks[i]);
                const zeroDense = new Float64Array(lexIndices.length);
                const lexPoolSize = Math.min(caps.binary + caps.bm25 + caps.recency, lexIndices.length);
                const { results: lexRanked } = rank(
                    lexChunks, zeroDense, new Float64Array(lexBm25),
                    cleanedQuery, lexPoolSize, lexRankConfig, bm25Bound,
                );
                for (const r of lexRanked) r.lexicalOnly = true;
                const liveLexRanked = lexRanked.filter(r => isLive(r.note_path));
                const lexResults = dedupByPath(liveLexRanked, topK, {
                    chunkTermMasks: lexMasks,
                    totalQueryTerms: bm25TotalTerms,
                });
                if (lexResults.length > 0) {
                    await runHydrateBodies(lexResults);
                    throwIfAborted();
                    const snippetChars = SNIPPET_PREVIEW_LIMITS[this.settings.snippetPreview].chars;
                    const passageTerms = buildPassageTerms(
                        cleanedQuery, t => this.cacheManager.bm25Cache?.termDocFraction(t) ?? 0);
                    for (const r of lexResults) r.snippet = makeSnippet(r.content, passageTerms, snippetChars);
                    await onPartial({
                        results: lexResults,
                        source: 'lexical',
                        cleanedQuery,
                    });
                    throwIfAborted();
                    lexPartialFired = true;
                }
            }
        }
        const lexPartialMs = performance.now() - lexPartialMsStart;

        const embedded = await embedPromise;
        throwIfAborted();
        const queryEmbedMs = embedded.queryEmbedMs;
        const iframeEmbedMs = embedded.iframeLatencyMs;
        const embedRoute = embedded.embedRoute;
        if (!embedded.ok) {
            if (embedded.reason === 'nonfinite') {
                await this.logger.appendError(
                    'searchQueryVectorNonFinite',
                    new Error(`Query embedding contains non-finite values (dim ${embedded.dim}) — corrupt embedder output; retry the search.`),
                );
            } else {
                await this.logger.appendError(
                    'searchDimMismatch',
                    new Error(
                        `Binary index was packed for ${bytesPerVec * 8}-d vectors but the loaded model emits ` +
                        `${embedded.dim}-d. Run "Seek: Full reindex" to rebuild.`,
                    ),
                );
            }
            throwIfAborted();
            const entry: SearchEntry = this.emptySearchEntry(query, cleanedQuery, filters, topK, searchId, idbReadMs, performance.now() - t0);
            entry.nameMatchMs = parseFloat(nameMatchMs.toFixed(2));
            entry.nameHitCount = nameHits.length;
            entry.nameEarlyPainted = nameEarlyPainted;
            entry.namePartialMs = parseFloat(namePartialMs.toFixed(2));
            throwIfAborted();
            await runAppendSearchTelemetry(entry);
            return { results: [], entry };
        }
        const queryVec = embedded.vector;

        const binaryTopIdx = binaryPromise ? await binaryPromise : [];
        throwIfAborted();
        const binaryMs = binaryStart > 0 ? performance.now() - binaryStart : 0;

        const unionSet = new Set<number>();
        for (const i of binaryTopIdx) unionSet.add(i);
        const binaryCount = unionSet.size;
        for (const i of bm25TopIdx) unionSet.add(i);
        const bm25Count = unionSet.size - binaryCount;
        for (const i of recencyTopIdx) unionSet.add(i);
        const recencyCount = unionSet.size - binaryCount - bm25Count;
        const candidateIndices = Array.from(unionSet);

        const fetchStart = performance.now();
        let fp32Maybe: Array<Float32Array | null>;
        if (residentInt8 && residentScales) {
            fp32Maybe = candidateIndices.map(idx =>
                dequantizeInt8(residentInt8.subarray(idx * embDim, (idx + 1) * embDim), residentScales[idx]));
        } else {
            const candidateIds = candidateIndices.map(i => orderedIds[i]);
            fp32Maybe = await this.store.getEmbeddingsByIds(candidateIds);
            throwIfAborted();
        }
        const selectFetchMs = performance.now() - fetchStart;

        const zeroFp32 = new Float32Array(queryVec.length);
        const alignStart = performance.now();
        const candidateChunks: ChunkMeta[] = [];
        const candidateFp32: Float32Array[] = [];
        const candidateBm25: number[] = [];
        const candidateMasks = new Map<string, number>();
        for (let i = 0; i < candidateIndices.length; i++) {
            const idx = candidateIndices[i];
            const aligned = alignCandidate(orderedChunks[idx], fp32Maybe[i], queryVec.length);
            if (!aligned) continue;
            candidateChunks.push(aligned.chunk);
            candidateFp32.push(aligned.missingFp32 ? zeroFp32 : (fp32Maybe[i] as Float32Array));
            candidateBm25.push(effectiveBm25[idx]);
            candidateMasks.set(aligned.chunk.chunk_id, bm25Masks[idx]);
        }
        const alignMs = performance.now() - alignStart;

        const cosineStart = performance.now();
        const denseScoresCand = cosineScores(queryVec, candidateFp32);
        const cosineMs = performance.now() - cosineStart;

        const rankConfig = {
            ...DEFAULT_RANKING_CONFIG,
            alpha: this.settings.denseWeight,
            titleBoost: this.settings.navTitleBoost,
            recencyEpsilon: recencyOverride?.epsilon ?? this.settings.recencyEpsilon,
            recencyHalfLifeDays: recencyOverride?.halfLifeDays ?? this.settings.recencyHalfLifeDays,
            recencyKey: this.settings.recencyKey,
            createdProp: this.settings.createdProp,
            ...(this.settings.fuzzyEnabled && this.cacheManager.bm25Cache && {
                titleFuzzy: (tok: string) => {
                    const cache = this.cacheManager.bm25Cache;
                    if (!cache || cache.hasIndexedTerm(tok)) return 0;
                    return FUZZY_BY_LENGTH(tok) || 0;
                },
            }),
        };
        const fusionStart = performance.now();
        const rankPoolSize = candidateChunks.length;
        const { results: rankedPool, breakdown } = rank(
            candidateChunks,
            denseScoresCand,
            new Float64Array(candidateBm25),
            cleanedQuery,
            rankPoolSize,
            rankConfig,
            bm25Bound,
        );
        const fusionMs = performance.now() - fusionStart;

        const liveRankedPool = rankedPool.filter(r => isLive(r.note_path));
        const results = dedupByPath(liveRankedPool, topK, {
            chunkTermMasks: candidateMasks,
            totalQueryTerms: bm25TotalTerms,
        });

        await runHydrateBodies(results);
        throwIfAborted();

        const bgStats = await this.cacheManager.getDenseBgStats();
        throwIfAborted();
        if (bgStats) {
            for (const r of results) {
                r.ranking_signals.confidence = calibratedConfidence(
                    r.ranking_signals.denseRaw, bgStats.mean, bgStats.std);
            }
        }

        const snippetStart = performance.now();
        const snippetChars = SNIPPET_PREVIEW_LIMITS[this.settings.snippetPreview].chars;
        const passageTerms = buildPassageTerms(
            cleanedQuery, t => this.cacheManager.bm25Cache?.termDocFraction(t) ?? 0);
        // Display-only: show the sibling chunk that covers more of the query
        // (display-chunk.ts). Rank, score, and signals stay the ranking chunk's.
        const displaySwaps = await this.selectDisplayChunks(results, rankedPool, passageTerms);
        throwIfAborted();
        for (const r of results) r.snippet = makeSnippet(r.content, passageTerms, snippetChars);
        const snippetMs = performance.now() - snippetStart;

        const rawDenseTop5 = topKByScore(denseScoresCand, candidateChunks, 5);
        const rawBm25Top5 = topKByScore(new Float64Array(candidateBm25), candidateChunks, 5);
        const traceDepth = this.settings.verboseTrace ? 50 : 10;
        const fusedTop50 = rankedPool.slice(0, traceDepth).map((r, i) => ({
            chunk_id: r.chunk_id,
            note_path: r.note_path,
            rank: i + 1,
            score: r.score,
            dense: r.ranking_signals.dense,
            denseRaw: r.ranking_signals.denseRaw,
            bm25: r.ranking_signals.bm25,
            recency: r.ranking_signals.recency,
            title_boost: r.ranking_signals.title_boost,
            title: r.title,
        }));

        const totalMs = performance.now() - t0;
        const entry: SearchEntry = {
            type: 'search',
            timestamp: new Date().toISOString(),
            query, topK,
            cleanedQuery, filters,
            idbReadMs: parseFloat(idbReadMs.toFixed(2)),
            binaryMs: parseFloat(binaryMs.toFixed(2)),
            selectFetchMs: parseFloat(selectFetchMs.toFixed(2)),
            alignMs: parseFloat(alignMs.toFixed(2)),
            queryEmbedMs: parseFloat(queryEmbedMs.toFixed(2)),
            iframeEmbedMs: parseFloat(iframeEmbedMs.toFixed(2)),
            embedRoute,
            cosineMs: parseFloat(cosineMs.toFixed(2)),
            bm25Ms: parseFloat(bm25Ms.toFixed(2)),
            bm25CacheHit,
            fusionMs: parseFloat(fusionMs.toFixed(2)),
            snippetMs: parseFloat(snippetMs.toFixed(2)),
            totalMs: parseFloat(totalMs.toFixed(2)),
            totalChunks: orderedChunks.length,
            binaryTopN: caps.binary,
            bm25TopM: caps.bm25,
            recencyTopK: caps.recency,
            binaryCount,
            bm25Count,
            recencyCount,
            candidateUnionSize: candidateChunks.length,
            binaryCacheHit: binaryCacheHitFlag,
            rawDenseTop5,
            rawBm25Top5,
            fusedTop50,
            alpha: rankConfig.alpha,
            recencyWeight: rankConfig.recencyEpsilon,
            recencyKey: rankConfig.recencyKey,
            bm25Coverage: applyCoverage,
            ...(displaySwaps.length > 0 && { displaySwaps }),
            prefixLastToken: this.settings.prefixLastToken,
            synonymExpansion: synEnabled,
            ...(synV2 && { synonymsV2: true, phraseMatesFired: phraseMates.length }),
            lexicalModel: useBm25f ? 'bm25f' : 'sum',
            ...(bfParams && {
                bm25fKnobs: {
                    title: bfParams.weights.title,
                    aliases: bfParams.weights.aliases,
                    properties: bfParams.weights.properties,
                    body: bfParams.weights.content,
                    k1: bfParams.k1,
                },
            }),
            searchableProperties: this.settings.searchableProperties,
            headingsField: this.settings.headingsField,
            nameMatchMs: parseFloat(nameMatchMs.toFixed(2)),
            nameHitCount: nameHits.length,
            nameEarlyPainted,
            namePartialMs: parseFloat(namePartialMs.toFixed(2)),
            lexPartialMs: parseFloat(lexPartialMs.toFixed(2)),
            lexPartialFired,
            bm25Bound: parseFloat(bm25Bound.toFixed(4)),
            searchId,
        };
        throwIfAborted();
        await runAppendSearchTelemetry(entry);

        void breakdown;
        return { results, entry };
    }

    // Swap a result's displayed chunk to a sibling from the same fused pool when
    // the sibling covers strictly more query terms (display-chunk.ts). .base
    // results are skipped because their heading_path selects a view. Keeps
    // score, ranking_signals, and note rank untouched, recording rank_chunk_id.
    private async selectDisplayChunks(
        results: ScoredChunk[],
        rankedPool: ScoredChunk[],
        terms: PassageTerm[],
    ): Promise<Array<{ note_path: string; rank_chunk_id: string; display_chunk_id: string }>> {
        const swaps: Array<{ note_path: string; rank_chunk_id: string; display_chunk_id: string }> = [];
        if (terms.length === 0) return swaps;
        const byPath = new Map<string, ScoredChunk[]>();
        for (const r of results) if (!r.note_path.endsWith('.base')) byPath.set(r.note_path, []);
        for (const c of rankedPool.slice(0, DISPLAY_POOL_DEPTH)) byPath.get(c.note_path)?.push(c);
        const rankIds = new Set(results.map(r => r.chunk_id));
        const need = [...byPath.values()].flat().filter(c => !rankIds.has(c.chunk_id));
        if (need.length === 0) return swaps;
        const bodies = await this.store.getBodiesByIds(need.map(c => c.chunk_id));
        const sibs = new Map<string, ScoredChunk>();
        need.forEach((c, i) => {
            const b = bodies[i];
            if (b != null) sibs.set(c.chunk_id, { ...c, content: b });
        });
        for (let i = 0; i < results.length; i++) {
            const r = results[i];
            const pool = byPath.get(r.note_path);
            if (!pool) continue;
            const siblings = pool.flatMap(c => sibs.get(c.chunk_id) ?? []);
            const d = pickDisplayChunk(r, siblings, terms, snippetPlainText);
            if (d === r) continue;
            results[i] = { ...d, score: r.score, ranking_signals: r.ranking_signals, rank_chunk_id: r.chunk_id };
            swaps.push({ note_path: r.note_path, rank_chunk_id: r.chunk_id, display_chunk_id: d.chunk_id });
        }
        return swaps;
    }
}
