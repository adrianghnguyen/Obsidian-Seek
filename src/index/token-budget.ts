// WS2.3 token-budget enforcement — the index-side correctness invariant.
//
// The dense channel embeds `title\n\ncontent` through a seq ladder capped at
// 512 tokens (SEQ_BUCKETS, iframe-runner.ts) with truncation:true. Anything
// past the truncation point is invisible to dense retrieval — measured at
// 21-26% of corpus tokens (2026-06-10, eval pack `95c08b8`), masked by the
// BM25 full-text backstop rather than absent. Two distinct defects produced
// that number, and this module + token-exact bucket routing fix one each:
//
//   1. AT-CAP loss: the chunker emits up to 6750-char (~1500-token) chunks;
//      everything past 512 actual tokens is cut no matter the bucket. Fixed
//      HERE: enforceTokenBudget re-splits any chunk whose composed embed
//      input exceeds the budget, packing paragraph units under it.
//   2. BELOW-CAP loss: chars/4.5 under-buckets dense text (code/URLs run
//      ~3.6 chars/token). Fixed in search.ts: route by exact token counts
//      (token-counts RPC) via selectIndexBucket, never the char estimate.
//
// Everything is verified against the model's own tokenizer (countTokens is
// the iframe's token-counts RPC) — estimates are only used to make the greedy
// pack cheap; every emitted part's COMPOSED input is recounted exactly. BPE
// counts aren't additive across joins, so an estimator-only version of this
// module would just rebuild the bug it deletes.
//
// Relevance posture (decision of record, 2026-06-10): this is NOT an nDCG
// play. ~512-token chunks measured flat vs shipped on the full system
// (small-chunk arm: −0.0002 personal / 0.0000 dnd / −0.0014 code), so the
// re-chunking is pre-validated relevance-safe; the gate is the invariant
// itself — dense-invisible share → 0 — checked in the eval-pack harness.
//
// Within-section overlap (2026-06-23): seam insurance for the long-section
// tail — when a super-section splits, each later part carries the prior part's
// trailing paragraph(s) so a straddling query meets a chunk with both sides.
// See OVERLAP_FRACTION / overlapSeed. Targeted, paragraph-only, capped; the
// straddle-query eval probe (gold chunk in a non-first part) is the gate.
//
// WS3 (2026-06-10): the unit boundary is the ATOM (atoms.ts) — paragraphs at
// blank lines, fences/tables/callouts whole. This module is also now the ONLY
// splitter in the pipeline (the chunker's char-based splitOversized is gone),
// so structural atomicity is enforced here: an atom over the content budget
// splits structure-aware — fences re-split at line boundaries with the fence
// REOPENED on every piece, tables repeat their header+delimiter rows, callouts
// split at ">"-line boundaries, paragraphs hard-split as before.
//
// Padding collapse + count gate (issue #4, 2026-07-06): a 5.9 MB pipe table
// whose cells were space-padded into ~2M-char lines cost the tokenizer a
// measured 1.86 GB peak / 9.3 s PER CALL (unigram lattice; padding runs
// ~127 chars/token vs ~4.5 prose, ~9.4 base64) — a renderer OOM on desktop
// (surfacing as ORT-wasm's 32-bit SafeInt "Tensor shape is too large" when
// the arena loses the race instead of V8), and far past the ~1.5 GB iOS
// jetsam line. Worse, splitTableAtom's header-bail meant the whole file was
// emitted as ONE 51K-token overBudget chunk, re-tokenized whole on every
// indexing pass — an eternal-retry churn. Two defenses, both DENSE-CHANNEL
// ONLY (stored chunk.content, chunk_ids, BM25 and snippets never change —
// code-block indentation must survive for display):
//   1. collapsePadding: horizontal-whitespace runs ≥ PAD_RUN_MIN collapse to
//      one space in every text this module counts and in embedInput itself.
//      Runs that long are alignment padding, never content — the issue-#4
//      file's real content is ~460 chars and embeds in 18 ms once collapsed.
//   2. The count gate (gatedCounter): after collapse no text packs more than
//      MAX_COLLAPSED_CHARS_PER_TOKEN chars into a token (see the constant's
//      bound argument), so a text longer than budget × that bound is over
//      budget BY CONSTRUCTION — answer with a char estimate instead of
//      tokenizing. The tokenizer never sees an input past the gate; the
//      estimate only steers oversize-split proportions, and every EMITTED
//      part is still exact-recounted by the verify loop (under the gate by
//      then, since its count must land ≤ budget to be emitted).

import type { Chunk } from '../types/types';
import { chunkIdFor } from './chunker';
import { parseAtoms, normalizeNewlines, type Atom } from './atoms';
import { currentModelSpec, formatDocumentText, type ModelSpec } from '../embedding/model-registry';
import { extractNoteName, depluralize } from '../search/bm25-text';
import { seekTokenize } from '../search/tokenize';
import { toDisplayForm } from '../search/prop-normalize';
import { ASSET_EXT_RE, MULTIMODAL_TOKEN_RE } from '../search/dense-clean';

// Batch token counter — exact counts, specials included, same tokenizer the
// forward pass uses. In production this is LocalEmbedder.tokenCounts (iframe
// RPC); tests inject a deterministic fake.
export type CountTokens = (texts: string[]) => Promise<number[]>;

/** Batched wrapper for hydrate oracle walks — coalesces iframe tokenCounts RPCs. */
export interface BatchedTokenCounter {
    countTokens: CountTokens;
    /** Drain any queued texts shorter than batchSize (end of a parallel file batch). */
    flush(): Promise<void>;
    getRpcCount(): number;
}

// Default batch width for reChunkLive — matches cheapYield cadence (search.ts).
export const TOKEN_COUNTS_BATCH = 8;

/**
 * Accumulates countTokens requests and flushes full batches to `underlying`.
 * Parallel enforceTokenBudget callers (reChunkLive file batches) coalesce in
 * the same microtask tick before a partial flush; sequential calls within one
 * note still get exact counts via a trailing partial flush.
 */
export function createBatchedTokenCounter(
    underlying: CountTokens,
    batchSize = TOKEN_COUNTS_BATCH,
): BatchedTokenCounter {
    if (batchSize < 1) throw new Error('batchSize must be >= 1');

    type Slot = {
        text: string;
        resolve: (n: number) => void;
        reject: (e: unknown) => void;
    };
    const queue: Slot[] = [];
    let rpcCount = 0;
    let sendChain: Promise<void> = Promise.resolve();

    const sendBatch = async (n: number): Promise<void> => {
        if (n <= 0) return;
        const batch = queue.splice(0, n);
        rpcCount++;
        try {
            const counts = await underlying(batch.map(s => s.text));
            if (counts.length !== batch.length) {
                throw new Error(`tokenCounts length mismatch: ${counts.length} !== ${batch.length}`);
            }
            for (let i = 0; i < batch.length; i++) batch[i].resolve(counts[i]);
        } catch (e) {
            for (const s of batch) s.reject(e);
        }
    };

    const drain = async (allowPartial: boolean): Promise<void> => {
        await Promise.resolve(); // let parallel countTokens enqueue in this tick
        while (queue.length >= batchSize) {
            await sendBatch(batchSize);
        }
        if (allowPartial && queue.length > 0) {
            await sendBatch(queue.length);
        }
    };

    const enqueue = (op: () => Promise<void>): Promise<void> => {
        sendChain = sendChain.then(op, op);
        return sendChain;
    };

    const countTokens: CountTokens = async (texts: string[]) => {
        if (texts.length === 0) return [];
        const promises = texts.map(text => new Promise<number>((resolve, reject) => {
            queue.push({ text, resolve, reject });
        }));
        await enqueue(() => drain(false));
        await enqueue(() => drain(true));
        return Promise.all(promises);
    };

    return {
        countTokens,
        flush: () => enqueue(() => drain(true)),
        getRpcCount: () => rpcCount,
    };
}

// The dense embed window: SEQ_BUCKETS' last rung. Mirrored by convention
// (importing iframe-runner here would drag the template string into tests).
export const TOKEN_BUDGET = 512;

// Horizontal-whitespace runs at least this long collapse to a single space in
// the dense channel (embedInput + every gatedCounter text). 16 is past any
// legitimate code indentation level that carries dense signal and far past
// prose; runs of 15 and under pass through untouched, so normal chunks'
// embed inputs — and therefore their vectors and counts — are byte-identical
// to the pre-collapse pipeline (no CHUNKER_VERSION bump, no fleet reindex).
export const PAD_RUN_MIN = 16;
const PAD_RUN_RE = new RegExp(`[ \\t]{${PAD_RUN_MIN},}`, 'g');

// Dense-channel padding collapse. Horizontal only — newlines are never
// touched, so line structure (atom boundaries, fence/table shapes) survives.
export function collapsePadding(text: string): string {
    return text.replace(PAD_RUN_RE, ' ');
}

// Upper bound on chars-per-token for COLLAPSED text, used by the count gate
// and the embedInput char cap. The only way past ~10 chars/token with this
// tokenizer is whitespace runs (measured: padding ~127, base64 ~9.4, prose
// ~4.5); post-collapse the longest run is PAD_RUN_MIN−1 chars, and no vocab
// piece approaches 64 chars — so `len > budget × 64 ⇒ count > budget` holds
// by construction, and the first budget-many tokens of any collapsed text
// lie inside its first budget × 64 chars (what makes the embedInput cap
// lossless for the truncation window).
export const MAX_COLLAPSED_CHARS_PER_TOKEN = 64;

// Estimator for gated (over-the-gate) texts only: same 4.5 chars/token the
// bucket estimate uses (selectBucket, iframe-runner.ts). It OVERSTATES token
// counts for the sparse text that gets gated, which is the safe direction —
// hardSplitByTokens cuts proportionally smaller heads, and the verify loop
// exact-recounts every emitted part anyway.
const CHARS_PER_TOKEN_EST = 4.5;

// Wraps the raw counter so that (a) every text is collapsed before the
// tokenizer sees it and (b) texts still over the gate after collapse are
// answered with a char estimate instead of being tokenized — the estimate is
// provably > budget (gate = budget × MAX_COLLAPSED_CHARS_PER_TOKEN and
// 64 > 4.5), so callers make the same over/under decision they would with an
// exact count. This is the single choke point: enforceTokenBudget wraps once
// and every internal countTokens call (units, header, verify, packLines,
// hardSplitByTokens) inherits both protections.
function gatedCounter(countTokens: CountTokens, budget: number): CountTokens {
    const gate = budget * MAX_COLLAPSED_CHARS_PER_TOKEN;
    return async (texts: string[]): Promise<number[]> => {
        const out = new Array<number>(texts.length);
        const passIdx: number[] = [];
        const pass: string[] = [];
        for (let i = 0; i < texts.length; i++) {
            const t = collapsePadding(texts[i]);
            if (t.length > gate) {
                out[i] = Math.max(budget + 1, Math.ceil(t.length / CHARS_PER_TOKEN_EST));
            } else {
                passIdx.push(i);
                pass.push(t);
            }
        }
        if (pass.length) {
            const counts = await countTokens(pass);
            for (let j = 0; j < pass.length; j++) out[passIdx[j]] = counts[j];
        }
        return out;
    };
}

// Below this content budget (title nearly fills the window) packing would
// emit hundred-sliver chunks; treat the title as pathological instead.
const MIN_CONTENT_BUDGET = 32;

// Within-section overlap (2026-06-23). When a single heading section is too big
// for the window and splits into multiple parts, each later part is seeded with
// up to this fraction of the content budget worth of the PREVIOUS part's
// trailing paragraphs — boundary insurance so a query whose answer straddles
// the cut still meets one chunk holding both sides. This is the ONLY overlap in
// the pipeline and it lives entirely inside splitChunk, so it is structurally
// confined to over-budget sections: under-budget sections pass through
// enforceTokenBudget untouched and never overlap with their neighbours across a
// heading boundary. The deleted WS3 char-splitter overlap (chunker.ts header)
// ran in series and duplicated across arbitrary cuts — this one is
// paragraph-only and capped (overlapSeed), so the old footgun can't recur. 0
// disables it.
const OVERLAP_FRACTION = 0.15;
// Token headroom kept between the seed + first fresh atom and the budget. Under
// realistic (near-additive) BPE join costs this keeps the exact recount from
// tipping a seeded head over budget, so the verify loop won't demote it. A
// pathological tokenizer with a huge per-`\n\n` premium (≫ the granite BPE's
// 1-2 tokens) could still force a demote that emits a seed-only part — harmless
// index redundancy, never a budget breach or content loss (the budget invariant
// is enforced unconditionally by the verify loop downstream).
const OVERLAP_JOIN_SLACK = 4;

const GEMMA_ALIAS_MAX_COUNT = 10;
const GEMMA_ALIAS_MAX_WORDS = 40;
const GEMMA_DESC_MAX_WORDS = 48;
const GEMMA_INERT_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|-?\d+(?:\.\d+)?|true|false|yes|no|on|off|null)$/i;
const GEMMA_URL_RE = /https?:\/\//i;
const GEMMA_NUM_TOK_RE = /^[+-]?\d+(?:\.\d+)?$/;

function canonicalTokens(s: string): string[] {
    return seekTokenize(s, { derived: false }).map(w => depluralize(w.toLowerCase()));
}

function isGemmaNoiseValue(v: string): boolean {
    if (!v || GEMMA_INERT_RE.test(v) || GEMMA_URL_RE.test(v) || ASSET_EXT_RE.test(v)) return true;
    const toks = v.split(/[,\s]+/).filter(Boolean);
    return toks.length >= 2 && toks.every(x => GEMMA_NUM_TOK_RE.test(x));
}

function lookupPropCI(props: Record<string, string | string[]> | undefined, key: string): string | string[] | undefined {
    if (!props) return undefined;
    if (key in props) return props[key];
    const target = key.toLowerCase();
    for (const [k, v] of Object.entries(props)) {
        if (k.toLowerCase() === target) return v;
    }
    return undefined;
}

function fallbackTitleAliases(title: string): string[] {
    let head = title;
    if (head.includes(' > ')) head = head.split(' > ')[0];
    const parts = head.split(' | ');
    return parts.length > 1 ? parts.slice(1).map(s => s.trim()).filter(Boolean) : [];
}

function buildGemmaTitle(c: Chunk): string {
    const baseTitle = extractNoteName(c);
    const headings = (c.heading_path ?? []).map(h => h.trim()).filter(Boolean);
    let segments: string[];
    if (headings.length === 0) {
        segments = baseTitle ? [baseTitle] : [];
    } else {
        const h0 = headings[0];
        const baseToks = canonicalTokens(baseTitle);
        const h0TokSet = new Set(canonicalTokens(h0));
        const h0SubsumesBase = baseTitle.length > 0 && (
            h0.toLowerCase() === baseTitle.toLowerCase()
            || (baseToks.length > 0 && baseToks.every(t => h0TokSet.has(t)))
        );
        segments = h0SubsumesBase ? [h0] : (baseTitle ? [baseTitle, h0] : [h0]);
        for (let i = 1; i < headings.length; i++) {
            const h = headings[i];
            if (h.toLowerCase() !== segments[segments.length - 1]?.toLowerCase()) {
                segments.push(h);
            }
        }
    }
    return segments.join(' — ').replace(MULTIMODAL_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
}

interface EmbedComposition {
    head: string;
    tail: string;
    compose: (content: string) => string;
}

function composeGemmaEmbedParts(c: Chunk, spec: ModelSpec): EmbedComposition {
    const cleanTitle = buildGemmaTitle(c);
    const coveredToks = new Set<string>(canonicalTokens(cleanTitle));
    const headerLines: string[] = [];

    // 1. Concise deduped aliases (excluding title/H1 duplicates, capped to protect body budget).
    const rawAliases = (c.metadata?.aliases?.length ? c.metadata.aliases : fallbackTitleAliases(c.title));
    const seenAliasLower = new Set<string>();
    const keptAliases: string[] = [];
    let aliasWords = 0;
    for (const raw of rawAliases) {
        const a = String(raw).replace(MULTIMODAL_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
        if (!a) continue;
        const lower = a.toLowerCase();
        if (seenAliasLower.has(lower)) continue;
        const toks = canonicalTokens(a);
        if (toks.length > 0 && toks.every(t => coveredToks.has(t))) continue;
        const words = a.split(/\s+/).length;
        if (keptAliases.length >= GEMMA_ALIAS_MAX_COUNT) break;
        if (keptAliases.length > 0 && aliasWords + words > GEMMA_ALIAS_MAX_WORDS) continue;
        keptAliases.push(a);
        seenAliasLower.add(lower);
        aliasWords += words;
        for (const t of toks) coveredToks.add(t);
    }
    if (keptAliases.length > 0) {
        headerLines.push(`Also known as: ${keptAliases.join(', ')}.`);
    }

    // 2. Clean labeled Description.
    const props = c.metadata?.properties;
    const rawDesc = lookupPropCI(props, 'description');
    if (rawDesc !== undefined) {
        const descRaw = Array.isArray(rawDesc) ? rawDesc.join(' ') : String(rawDesc);
        let desc = toDisplayForm(descRaw).replace(MULTIMODAL_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
        if (desc && !isGemmaNoiseValue(desc)) {
            const words = desc.split(/\s+/);
            if (words.length > GEMMA_DESC_MAX_WORDS) desc = words.slice(0, GEMMA_DESC_MAX_WORDS).join(' ');
            headerLines.push(`Description: ${desc}`);
            for (const t of canonicalTokens(desc)) coveredToks.add(t);
        }
    }

    // 3. Clean labeled Topics (from topics/topic + categories/category).
    const topicVals: string[] = [];
    const seenTopicLower = new Set<string>();
    for (const key of ['topics', 'topic', 'categories', 'category']) {
        const raw = lookupPropCI(props, key);
        if (raw === undefined) continue;
        const items = Array.isArray(raw) ? raw : [raw];
        for (const item of items) {
            const v = toDisplayForm(String(item)).replace(MULTIMODAL_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
            if (!v || isGemmaNoiseValue(v)) continue;
            const lower = v.toLowerCase();
            if (seenTopicLower.has(lower)) continue;
            const toks = canonicalTokens(v);
            if (toks.length > 0 && toks.every(t => coveredToks.has(t))) continue;
            topicVals.push(v);
            seenTopicLower.add(lower);
            for (const t of toks) coveredToks.add(t);
        }
    }
    if (topicVals.length > 0) {
        headerLines.push(`Topics: ${topicVals.join(', ')}.`);
    }

    // 4. Preserve remaining novel denseSuffix tokens (tags, author, subtitle, location, custom props)
    // without duplicating title, aliases, description, or topics already emitted above.
    let remainingSuffix = '';
    if (c.denseSuffix) {
        const novelWords: string[] = [];
        for (const w of c.denseSuffix.replace(MULTIMODAL_TOKEN_RE, ' ').split(/\s+/).filter(Boolean)) {
            const toks = canonicalTokens(w);
            if (toks.length > 0 && toks.every(t => coveredToks.has(t))) continue;
            novelWords.push(w);
            for (const t of toks) coveredToks.add(t);
        }
        remainingSuffix = novelWords.join(' ');
    }

    const promptHead = formatDocumentText('', spec, cleanTitle);
    const metaHeader = headerLines.join('\n');
    const head = metaHeader ? `${promptHead}${metaHeader}\n\n` : promptHead;
    const tail = remainingSuffix ? `\n\n${remainingSuffix}` : '';
    return {
        head,
        tail,
        compose: (content: string) => {
            const safeContent = content.replace(MULTIMODAL_TOKEN_RE, ' ');
            const full = safeContent
                ? `${head}${safeContent}${tail}`
                : `${promptHead}${[metaHeader, remainingSuffix].filter(Boolean).join('\n\n')}`;
            return collapsePadding(full).slice(0, TOKEN_BUDGET * MAX_COLLAPSED_CHARS_PER_TOKEN);
        },
    };
}

function buildEmbedComposition(c: Chunk, spec: ModelSpec): EmbedComposition {
    if (spec.documentPrefix.startsWith('title: none | text: ')) {
        return composeGemmaEmbedParts(c, spec);
    }
    const prefix = spec.documentPrefix || '';
    const head = `${prefix}${c.title}\n\n`;
    const tail = c.denseSuffix ? `\n\n${c.denseSuffix}` : '';
    return {
        head,
        tail,
        compose: (content: string) => {
            const full = `${head}${content}${tail}`;
            return collapsePadding(full).slice(0, TOKEN_BUDGET * MAX_COLLAPSED_CHARS_PER_TOKEN);
        },
    };
}

// THE embed-input composition. search.ts routing and the doc side of the
// query path both assume this single source of truth — compose it in one
// place so the counted text and the embedded text can never drift.
// Granite (!spec.documentPrefix) keeps the exact `title\n\ncontent[\n\nsuffix]`
// shape; EmbeddingGemma 2 produces native `title: <cleanTitle> | text: ...`
// with deduped concise aliases and clean labeled metadata.
export function embedInput(c: Chunk, spec: ModelSpec = currentModelSpec()): string {
    return buildEmbedComposition(c, spec).compose(c.content);
}

export interface TokenBudgetResult {
    chunks: Chunk[];
    // Exact token count of each chunk's embed input, parallel to `chunks` —
    // search.ts routes each chunk into its seq bucket with these.
    counts: number[];
    // Input chunks that had to be re-split (telemetry).
    splits: number;
    // Outputs still over budget — only reachable via a title that (nearly)
    // fills the window by itself, which cannot be split. These truncate at
    // the cap and are the only permitted nonzero in the harness gate.
    overBudget: number;
}

export async function enforceTokenBudget(
    chunks: Chunk[],
    countTokens: CountTokens,
    budget = TOKEN_BUDGET,
    spec: ModelSpec = currentModelSpec(),
): Promise<TokenBudgetResult> {
    // Single choke point for the issue-#4 defenses: every count below — here
    // and throughout splitChunk — goes through the collapsed, gated counter.
    countTokens = gatedCounter(countTokens, budget);
    const counts = chunks.length ? await countTokens(chunks.map(c => embedInput(c, spec))) : [];
    const outChunks: Chunk[] = [];
    const outCounts: number[] = [];
    let splits = 0;
    let overBudget = 0;

    for (let i = 0; i < chunks.length; i++) {
        if (counts[i] <= budget) {
            outChunks.push(chunks[i]);
            outCounts.push(counts[i]);
            continue;
        }
        splits++;
        const r = await splitChunk(chunks[i], counts[i], countTokens, budget, spec);
        overBudget += r.overBudget;
        outChunks.push(...r.parts);
        outCounts.push(...r.counts);
    }
    return { chunks: outChunks, counts: outCounts, splits, overBudget };
}

interface SplitResult {
    parts: Chunk[];
    counts: number[];
    overBudget: number;
}

interface TrackedAtom extends Atom {
    // 0-based inclusive line offsets within the parent chunk's normalized content.
    startOff: number;
    endOff: number;
}

function trackAtoms(content: string): { atoms: TrackedAtom[]; totalLines: number } {
    const contentLines = normalizeNewlines(content).split('\n');
    const raw = parseAtoms(content);
    const atoms: TrackedAtom[] = [];
    let cursor = 0;
    for (const a of raw) {
        const aLines = a.text.split('\n');
        const firstTrim = aLines[0].trim();
        let pos = cursor;
        while (pos < contentLines.length && contentLines[pos].trim() !== firstTrim) pos++;
        if (pos >= contentLines.length) pos = Math.min(cursor, Math.max(0, contentLines.length - 1));
        const startOff = pos;
        const endOff = Math.min(Math.max(0, contentLines.length - 1), pos + aLines.length - 1);
        atoms.push({ ...a, startOff, endOff });
        cursor = endOff + 1;
    }
    return { atoms, totalLines: contentLines.length };
}

async function splitChunk(
    chunk: Chunk,
    originalCount: number,
    countTokens: CountTokens,
    budget: number,
    spec: ModelSpec = currentModelSpec(),
): Promise<SplitResult> {
    const comp = buildEmbedComposition(chunk, spec);
    // Overhead: tokens the prompt/title/metadata header + trailing suffix
    // contribute to EVERY part's input. Counted separately; any ±1-2-token BPE
    // join slack is absorbed by the verify loop below (which recounts the full
    // composed input via comp.compose).
    const [titleCount] = await countTokens([comp.head]);
    const [suffixCount] = comp.tail ? await countTokens([comp.tail]) : [0];
    const overhead = titleCount + suffixCount;
    const contentBudget = budget - overhead;
    if (contentBudget < MIN_CONTENT_BUDGET) {
        // A title can't be split — emit unchanged, let the cap truncate, and
        // surface it (telemetry + harness gate). In practice zero: it takes a
        // ~500-token alias pile-up to get here.
        return { parts: [chunk], counts: [originalCount], overBudget: 1 };
    }

    // Units = atoms (WS3): paragraphs at blank lines; fences, tables and
    // callouts WHOLE. Track per-atom line offsets so split parts get accurate
    // start_line/end_line coordinates without altering chunk_id.
    const { atoms: tracked, totalLines } = trackAtoms(chunk.content);
    let units: TrackedAtom[] = tracked;
    {
        const unitCounts = await countTokens(units.map(u => u.text));
        const expanded: TrackedAtom[] = [];
        for (let i = 0; i < units.length; i++) {
            if (unitCounts[i] <= contentBudget) expanded.push(units[i]);
            else expanded.push(...await splitAtom(units[i], countTokens, contentBudget));
        }
        units = expanded;
    }

    // Greedy pack on per-unit counts. Each standalone count pays the special
    // tokens (~2) that the composed input pays only once, and the '\n\n'
    // joiner is ~1 token — so summing unit counts OVERESTIMATES the composed
    // count and the pack is conservative by construction; the verify loop
    // almost never demotes.
    const unitCounts = await countTokens(units.map(u => u.text));
    const overlapCap = Math.round(contentBudget * OVERLAP_FRACTION);
    const groups: TrackedAtom[][] = [];
    let cur: TrackedAtom[] = [];
    let curCounts: number[] = [];
    let curSum = 0;
    for (let i = 0; i < units.length; i++) {
        if (cur.length && overhead + curSum + unitCounts[i] > budget) {
            groups.push(cur);
            const room = budget - overhead - unitCounts[i] - OVERLAP_JOIN_SLACK;
            const seed = overlapSeed(cur, curCounts, Math.min(overlapCap, room));
            cur = seed.atoms;
            curCounts = seed.counts;
            curSum = seed.sum;
        }
        cur.push(units[i]);
        curCounts.push(unitCounts[i]);
        curSum += unitCounts[i];
    }
    if (cur.length) groups.push(cur);

    // Verify: recount each group's COMPOSED input exactly. Over budget with
    // >1 unit → demote the last unit into its own group (strictly smaller →
    // terminates). Over budget with 1 unit (estimator slack at the boundary)
    // → structure-aware split, tighter; if it can't shrink, accept + count
    // overBudget.
    const finalGroups: TrackedAtom[][] = [];
    const finalCounts: number[] = [];
    let overBudget = 0;
    for (const g of groups) {
        const work: TrackedAtom[][] = [g];
        while (work.length) {
            const grp = work.shift()!;
            const [c] = await countTokens([comp.compose(joinAtoms(grp))]);
            if (c <= budget) {
                finalGroups.push(grp);
                finalCounts.push(c);
                continue;
            }
            if (grp.length > 1) {
                work.unshift(grp.slice(0, -1), grp.slice(-1));
            } else {
                const pieces = await splitAtom(
                    grp[0], countTokens, Math.max(MIN_CONTENT_BUDGET, contentBudget - 8));
                if (pieces.length === 1) {
                    finalGroups.push(grp);
                    finalCounts.push(c);
                    overBudget++;
                } else {
                    work.unshift(...pieces.map(p => [p]));
                }
            }
        }
    }

    // Materialize parts. Same title (embedded/BM25-boosted/hashed), fresh
    // path-salted chunk_id per distinct content, display-only part numbering
    // — never in `title`. Compute accurate per-part start_line/end_line from
    // tracked atom offsets (chunkIdFor does not hash line numbers).
    const displayBase = chunk.displayTitle ?? chunk.title;
    const canMapLines = finalGroups.length > 1 && totalLines > 1 && chunk.end_line > chunk.start_line;
    const mapOff = (off: number): number => {
        const clamped = Math.max(0, Math.min(totalLines - 1, off));
        return chunk.start_line + Math.round((clamped / (totalLines - 1)) * (chunk.end_line - chunk.start_line));
    };
    const parts = finalGroups.map((g, gi): Chunk => {
        const content = joinAtoms(g);
        let startLine = chunk.start_line;
        let endLine = chunk.end_line;
        if (canMapLines && g.length > 0) {
            let minOff = g[0].startOff;
            let maxOff = g[0].endOff;
            for (let k = 1; k < g.length; k++) {
                if (g[k].startOff < minOff) minOff = g[k].startOff;
                if (g[k].endOff > maxOff) maxOff = g[k].endOff;
            }
            startLine = mapOff(minOff);
            endLine = Math.max(startLine, mapOff(maxOff));
        }
        const part: Chunk = {
            ...chunk,
            content,
            start_line: startLine,
            end_line: endLine,
            // `...chunk` already carried denseSuffix onto the part, so embedInput
            // appends it — the id must include it too (4th arg) to stay == bytes.
            chunk_id: chunkIdFor(chunk.note_path, chunk.title, content, chunk.denseSuffix),
        };
        if (finalGroups.length > 1) part.displayTitle = `${displayBase} (part ${gi + 1})`;
        return part;
    });
    return { parts, counts: finalCounts, overBudget };
}

function joinAtoms(atoms: Atom[]): string {
    return atoms.map(a => a.text).join('\n\n');
}

// Trailing PARAGRAPH atoms of a just-closed group, newest-first up to `limit`
// tokens, returned in document order so the seeded group reads forward. Stops
// at the first non-paragraph atom — a table header, reopened fence or callout
// marker must never be duplicated into the next part — and at the first atom
// that would breach `limit`. `limit` ≤ 0 → empty (no room beside the breaking
// atom). A hard-split blob piece is type 'paragraph' but ~budget-sized, so the
// limit, not the type guard, keeps it out. Exported for direct guard tests.
export function overlapSeed<T extends Atom>(
    group: T[],
    counts: number[],
    limit: number,
): { atoms: T[]; counts: number[]; sum: number } {
    const atoms: T[] = [];
    const outCounts: number[] = [];
    let sum = 0;
    for (let k = group.length - 1; k >= 0; k--) {
        if (group[k].type !== 'paragraph') break;
        if (sum + counts[k] > limit) break;
        atoms.unshift(group[k]);
        outCounts.unshift(counts[k]);
        sum += counts[k];
    }
    return { atoms, counts: outCounts, sum };
}

// Structure-aware oversize split — the WS3 invariant's enforcement point.
// Returns ≥1 atoms; a return of exactly the input (length 1, same text)
// means "cannot shrink" and the caller accepts it as overBudget. Termination
// for every type: pieces strictly shrink (fewer lines / shorter text) or the
// single-piece return ends the recursion.
async function splitAtom(
    atom: TrackedAtom,
    countTokens: CountTokens,
    maxTokens: number,
): Promise<TrackedAtom[]> {
    switch (atom.type) {
        case 'fence': return splitFenceAtom(atom, countTokens, maxTokens);
        case 'table': return splitTableAtom(atom, countTokens, maxTokens);
        case 'callout': return splitLinesAtom(atom, countTokens, maxTokens);
        default: {
            const pieces = await hardSplitByTokens(atom.text, countTokens, maxTokens);
            if (pieces.length <= 1) return [atom];
            const span = atom.endOff - atom.startOff;
            return pieces.map((text, idx): TrackedAtom => {
                const startOff = span > 0
                    ? atom.startOff + Math.floor((idx / pieces.length) * (span + 1))
                    : atom.startOff;
                const endOff = span > 0
                    ? (idx === pieces.length - 1
                        ? atom.endOff
                        : Math.max(startOff, atom.startOff + Math.floor(((idx + 1) / pieces.length) * (span + 1)) - 1))
                    : atom.endOff;
                return { type: 'paragraph', text, startOff, endOff };
            });
        }
    }
}

interface LineGroup {
    lines: string[];
    startIdx: number;
    endIdx: number;
}

// Fence-reopen split (decision of record, plan §WS3): an oversize fence
// splits at LINE boundaries only, and every piece is re-wrapped — the
// original opening line (marker + info string, so syntax highlighting and
// language identity survive) plus a bare close marker. An unterminated
// fence's pieces all get closed; that normalization is the price of every
// piece being a valid, renderable fence.
async function splitFenceAtom(
    atom: TrackedAtom,
    countTokens: CountTokens,
    maxTokens: number,
): Promise<TrackedAtom[]> {
    const lines = atom.text.split('\n');
    const opening = lines[0];
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(opening)![1];
    const closeRe = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
    const lastM = lines.length > 1 ? closeRe.exec(lines[lines.length - 1]) : null;
    const hasClose = lastM !== null && lastM[1][0] === marker[0] && lastM[1].length >= marker.length;
    const body = lines.slice(1, hasClose ? -1 : undefined);
    if (body.length <= 1) return [atom]; // nothing to split at line granularity

    const [wrapperCount] = await countTokens([`${opening}\n${marker}`]);
    const lineBudget = maxTokens - wrapperCount;
    if (lineBudget < 8) return [atom]; // pathological wrapper; accept as-is

    const groups = await packLines(body, countTokens, lineBudget);
    if (groups.length <= 1) return [atom];
    const bodyBase = atom.startOff + 1;
    return groups.map((g, idx): TrackedAtom => ({
        type: 'fence',
        text: `${opening}\n${g.lines.join('\n')}\n${marker}`,
        startOff: idx === 0 ? atom.startOff : Math.min(atom.endOff, bodyBase + g.startIdx),
        endOff: idx === groups.length - 1 ? atom.endOff : Math.min(atom.endOff, bodyBase + g.endIdx),
    }));
}

// Table split: pieces at ROW boundaries, header + delimiter rows repeated on
// every piece so each stays a valid, self-describing GFM table.
async function splitTableAtom(
    atom: TrackedAtom,
    countTokens: CountTokens,
    maxTokens: number,
): Promise<TrackedAtom[]> {
    const lines = atom.text.split('\n');
    if (lines.length <= 3) return [atom]; // header + delim + ≤1 row
    const header = lines.slice(0, 2);
    const rows = lines.slice(2);

    const [headerCount] = await countTokens([header.join('\n')]);
    const rowBudget = maxTokens - headerCount;
    if (rowBudget < 8) return [atom];

    const groups = await packLines(rows, countTokens, rowBudget);
    if (groups.length <= 1) return [atom];
    const rowsBase = atom.startOff + 2;
    return groups.map((g, idx): TrackedAtom => ({
        type: 'table',
        text: [...header, ...g.lines].join('\n'),
        startOff: idx === 0 ? atom.startOff : Math.min(atom.endOff, rowsBase + g.startIdx),
        endOff: idx === groups.length - 1 ? atom.endOff : Math.min(atom.endOff, rowsBase + g.endIdx),
    }));
}

// Callout/blockquote split: line-boundary pieces, no wrapper. Each piece is
// still a run of ">" lines (a valid blockquote); only the first carries the
// [!type] marker — acceptable, the type line is presentation not content.
async function splitLinesAtom(
    atom: TrackedAtom,
    countTokens: CountTokens,
    maxTokens: number,
): Promise<TrackedAtom[]> {
    const lines = atom.text.split('\n');
    if (lines.length <= 1) return [atom];
    const groups = await packLines(lines, countTokens, maxTokens);
    if (groups.length <= 1) return [atom];
    return groups.map((g, idx): TrackedAtom => ({
        type: atom.type,
        text: g.lines.join('\n'),
        startOff: idx === 0 ? atom.startOff : Math.min(atom.endOff, atom.startOff + g.startIdx),
        endOff: idx === groups.length - 1 ? atom.endOff : Math.min(atom.endOff, atom.startOff + g.endIdx),
    }));
}

// Greedy line packer shared by the structural splitters. A single line over
// the budget goes through hardSplitByTokens (degenerate but bounded — the
// JWT-blob class); its pieces ride as pseudo-lines preserving their source idx.
async function packLines(
    lines: string[],
    countTokens: CountTokens,
    budget: number,
): Promise<LineGroup[]> {
    let work: Array<{ text: string; srcIdx: number }> = lines.map((text, srcIdx) => ({ text, srcIdx }));
    {
        const counts = await countTokens(work.map(w => w.text));
        const expanded: Array<{ text: string; srcIdx: number }> = [];
        for (let i = 0; i < work.length; i++) {
            if (counts[i] <= budget) expanded.push(work[i]);
            else {
                const pieces = await hardSplitByTokens(work[i].text, countTokens, budget);
                for (const text of pieces) expanded.push({ text, srcIdx: work[i].srcIdx });
            }
        }
        work = expanded;
    }
    const counts = await countTokens(work.map(w => w.text));
    const groups: LineGroup[] = [];
    let curLines: string[] = [];
    let curStart = 0;
    let curEnd = 0;
    let curSum = 0;
    for (let i = 0; i < work.length; i++) {
        if (curLines.length && curSum + counts[i] > budget) {
            groups.push({ lines: curLines, startIdx: curStart, endIdx: curEnd });
            curLines = [];
            curSum = 0;
        }
        if (curLines.length === 0) curStart = work[i].srcIdx;
        curEnd = work[i].srcIdx;
        curLines.push(work[i].text);
        curSum += counts[i];
    }
    if (curLines.length) groups.push({ lines: curLines, startIdx: curStart, endIdx: curEnd });
    return groups;
}

// Token-proportional char bisection, recount-verified. Splits at the last
// space before the proportional cut so words stay intact; falls back to a
// mid-cut on space-less text (the JWT-blob class). Every split strictly
// shrinks the piece, so it terminates on any input; a piece that cannot be
// shrunk further is returned as-is (caller decides whether that's fatal).
async function hardSplitByTokens(
    text: string,
    countTokens: CountTokens,
    maxTokens: number,
): Promise<string[]> {
    const out: string[] = [];
    const work: string[] = [text];
    let guard = text.length + 1;
    while (work.length) {
        if (guard-- <= 0) {
            out.push(...work);
            break;
        }
        const t = work.shift()!;
        const [c] = await countTokens([t]);
        if (c <= maxTokens || t.length <= 1) {
            out.push(t);
            continue;
        }
        let at = Math.max(1, Math.floor((t.length * maxTokens / c) * 0.9));
        const sp = t.lastIndexOf(' ', at);
        if (sp > 0) at = sp;
        at = Math.min(at, t.length - 1);
        const head = t.slice(0, at).trim();
        const tail = t.slice(at).trim();
        if (!head || !tail) {
            out.push(t); // degenerate (whitespace-only side) — accept as-is
            continue;
        }
        work.unshift(head, tail);
    }
    return out;
}
