// Telescope preview pane: lightweight DOM from vault text (no MarkdownRenderer).
// Ported from Fast Find preview.ts patterns — classify, segment, caps, lazy lines.

import type { TelescopePreviewDepth } from '../types/types';
import { ENGLISH_STOPWORDS, depluralize, foldDiacritics } from '../search/bm25';
import { seekTokenize } from '../search/tokenize';
import { bestPassageLine, type PassageTerm } from './passage';

/** Render budgets for each Display → telescope preview depth preset. */
export interface TelescopePreviewLimits {
    maxLines: number;
    maxMarks: number;
    maxStyles: number;
    maxLineChars: number;
    maxLineStyles: number;
}

export const TELESCOPE_PREVIEW_LIMITS: Record<TelescopePreviewDepth, TelescopePreviewLimits> = {
    compact: { maxLines: 600, maxMarks: 60, maxStyles: 600, maxLineChars: 800, maxLineStyles: 30 },
    standard: { maxLines: 1500, maxMarks: 120, maxStyles: 1200, maxLineChars: 1200, maxLineStyles: 40 },
    large: { maxLines: 4000, maxMarks: 200, maxStyles: 2000, maxLineChars: 2000, maxLineStyles: 50 },
};

/** Resolves depth preset caps (unknown values fall back to large for backward compatibility). */
export function telescopePreviewLimitsFor(depth: TelescopePreviewDepth): TelescopePreviewLimits {
    return TELESCOPE_PREVIEW_LIMITS[depth] ?? TELESCOPE_PREVIEW_LIMITS.large;
}

/** @deprecated Use TELESCOPE_PREVIEW_LIMITS.large — kept for tests referencing legacy module caps. */
export const MAX_PREVIEW_LINES = TELESCOPE_PREVIEW_LIMITS.large.maxLines;
/** @deprecated Use TELESCOPE_PREVIEW_LIMITS.large */
export const MAX_PREVIEW_MARKS = TELESCOPE_PREVIEW_LIMITS.large.maxMarks;
/** @deprecated Use TELESCOPE_PREVIEW_LIMITS.large */
export const MAX_PREVIEW_STYLES = TELESCOPE_PREVIEW_LIMITS.large.maxStyles;
/** @deprecated Use TELESCOPE_PREVIEW_LIMITS.large */
export const MAX_LINE_CHARS = TELESCOPE_PREVIEW_LIMITS.large.maxLineChars;
/** @deprecated Use TELESCOPE_PREVIEW_LIMITS.large */
export const MAX_LINE_STYLES = TELESCOPE_PREVIEW_LIMITS.large.maxLineStyles;
const LAZY_MARGIN = 200;
const CACHE_SIZE = 20;
const MIN_TERM = 2;

/** Classified preview line kind for heading, fenced code, or plain text styling. */
export type PreviewLineKind = 'h1' | 'h2' | 'h3' | 'code' | 'text';

/** One classified note line with display text and styling kind. */
export interface PreviewLine {
    kind: PreviewLineKind;
    /** Display text: heading markers stripped, everything else verbatim. */
    text: string;
}

/** Text run within a line with optional link/tag style and query highlight mark. */
export interface PreviewSegment {
    text: string;
    style: 'link' | 'tag' | null;
    mark: boolean;
}

const HEADING = /^(#{1,3})[ \t]+(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TAG_BODY = /[\p{L}\p{N}_\-/]+/uy;

/** Line index range `[from, toExclusive)` for a leading YAML `---` … `---` block, or null. */
export function frontmatterLineRange(lines: string[]): { from: number; toExclusive: number } | null {
    if (lines.length < 2 || lines[0].trim() !== '---') return null;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === '---') return { from: 0, toExclusive: i + 1 };
    }
    return null;
}

const WORD_CHAR_RE = /[\p{L}\p{M}\p{N}_]/u;

/** Lowercase, diacritic-folded, stopword-free highlight terms from a cleaned query string. */
export function telescopeQueryTerms(cleanedQuery: string): string[] {
    // Strip bare `-term` negations before canonical tokenization so negated words
    // are never highlighted.
    const positive = cleanedQuery
        .split(/\s+/)
        .filter(tok => tok.length > 0 && !tok.startsWith('-'))
        .join(' ');
    const tokens = seekTokenize(positive, { derived: false });

    const collect = (dropStopwords: boolean): string[] => {
        const out: string[] = [];
        for (const raw of tokens) {
            const folded = foldDiacritics(raw.toLowerCase());
            if (folded.length < MIN_TERM) continue;
            if (dropStopwords && ENGLISH_STOPWORDS.has(folded)) continue;
            if (!out.includes(folded)) out.push(folded);
            const stem = depluralize(folded);
            if (stem.length >= MIN_TERM && stem !== folded && !out.includes(stem)) {
                out.push(stem);
            }
        }
        return out;
    };

    const content = collect(true);
    return content.length > 0 ? content : collect(false);
}

/** Classifies raw note lines into ATX headings, fenced code blocks, or text. */
export function classifyPreviewLines(lines: string[]): PreviewLine[] {
    let fence: string | null = null;
    return lines.map((line) => {
        const f = FENCE.exec(line);
        if (fence !== null) {
            if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = null;
            return { kind: 'code', text: line };
        }
        if (f) {
            fence = f[1];
            return { kind: 'code', text: line };
        }
        const h = HEADING.exec(line);
        if (h) return { kind: `h${h[1].length}` as PreviewLineKind, text: h[2] };
        return { kind: 'text', text: line };
    });
}

/** Mutable counters limiting marks and styles while segmenting preview lines. */
export interface PreviewBudget {
    marks: number;
    styles: number;
}

function isBoundaryMatch(text: string, start: number, len: number): boolean {
    if (start > 0 && WORD_CHAR_RE.test(text[start - 1])) return false;
    const end = start + len;
    // Short 2-char terms ("up", "in") require a full word boundary on both sides
    // so they never light up prefixes like "update" or "index". Longer terms
    // allow prefix hits (e.g. "story" -> "stories", "data" -> "database").
    if (len <= 2 && end < text.length && WORD_CHAR_RE.test(text[end])) return false;
    return true;
}

function findNextBoundary(haystack: string, needle: string, from: number): number {
    let at = haystack.indexOf(needle, from);
    while (at >= 0) {
        if (isBoundaryMatch(haystack, at, needle.length)) return at;
        at = haystack.indexOf(needle, at + 1);
    }
    return -1;
}

/** Finds non-overlapping word-boundary query term highlight ranges on a line under the mark budget. */
function markRanges(text: string, terms: string[], budget: PreviewBudget): [number, number][] {
    const lower = text.toLowerCase();
    const usable = terms
        .map(t => foldDiacritics(t.toLowerCase()))
        .filter((t, i, arr) => t.length >= MIN_TERM && arr.indexOf(t) === i);
    if (lower.length !== text.length || usable.length === 0) return [];
    // Fold per-char when length-preserving so accented notes match unaccented terms
    // without shifting character offsets.
    const folded = foldDiacritics(lower);
    const searchText = folded.length === text.length ? folded : lower;
    const next = usable.map((t) => findNextBoundary(searchText, t, 0));
    const out: [number, number][] = [];
    let pos = 0;
    while (budget.marks > 0) {
        let best = -1;
        let len = 0;
        for (let k = 0; k < usable.length; k++) {
            if (next[k] >= 0 && next[k] < pos) next[k] = findNextBoundary(searchText, usable[k], pos);
            const at = next[k];
            if (at >= 0 && (best < 0 || at < best || (at === best && usable[k].length > len))) {
                best = at;
                len = usable[k].length;
            }
        }
        if (best < 0) break;
        out.push([best, best + len]);
        budget.marks--;
        pos = best + len;
    }
    return out;
}

/** Finds wikilink and hashtag tag character ranges on a line up to the style cap. */
function styleRanges(text: string, cap: number): [number, number, 'link' | 'tag'][] {
    const out: [number, number, 'link' | 'tag'][] = [];
    let pos = 0;
    let link = text.indexOf('[[');
    let hash = text.indexOf('#');
    while (out.length < cap) {
        if (link >= 0 && link < pos) link = text.indexOf('[[', pos);
        if (hash >= 0 && hash < pos) hash = text.indexOf('#', pos);
        if (link < 0 && hash < 0) break;
        if (link >= 0 && (hash < 0 || link < hash)) {
            const close = text.indexOf(']]', link + 2);
            if (close < 0) {
                link = -1;
                continue;
            }
            if (close === link + 2) {
                pos = link + 2;
                continue;
            }
            const s = link > pos && text[link - 1] === '!' ? link - 1 : link;
            out.push([s, close + 2, 'link']);
            pos = close + 2;
            continue;
        }
        pos = hash + 1;
        if (hash > 0 && !/[\s(]/.test(text[hash - 1])) continue;
        TAG_BODY.lastIndex = hash + 1;
        const m = TAG_BODY.exec(text);
        if (!m) continue;
        pos = hash + 1 + m[0].length;
        if (!/^\d+$/.test(m[0])) out.push([hash, pos, 'tag']);
    }
    return out;
}

/** Splits one line into styled and marked segments respecting per-line and global budgets. */
export function segmentPreviewLine(
    text: string,
    terms: string[],
    budget: PreviewBudget,
    plain: boolean,
    lineCaps: Pick<TelescopePreviewLimits, 'maxLineChars' | 'maxLineStyles'> = TELESCOPE_PREVIEW_LIMITS.large,
): PreviewSegment[] {
    let cut = false;
    if (text.length > lineCaps.maxLineChars) {
        let n = lineCaps.maxLineChars;
        const c = text.charCodeAt(n - 1);
        if (c >= 0xd800 && c <= 0xdbff) n--;
        text = text.slice(0, n);
        cut = true;
    }
    const styles = plain ? [] : styleRanges(text, Math.min(lineCaps.maxLineStyles, budget.styles));
    budget.styles -= styles.length;
    const marks = markRanges(text, terms, budget);
    const points = [0, text.length];
    for (const [s, e] of styles) points.push(s, e);
    for (const [s, e] of marks) points.push(s, e);
    points.sort((a, b) => a - b);
    const out: PreviewSegment[] = [];
    let si = 0;
    let mi = 0;
    for (let i = 0; i + 1 < points.length; i++) {
        const s = points[i];
        const e = points[i + 1];
        if (s === e) continue;
        while (si < styles.length && styles[si][1] <= s) si++;
        while (mi < marks.length && marks[mi][1] <= s) mi++;
        const style = si < styles.length && styles[si][0] <= s ? styles[si][2] : null;
        const mark = mi < marks.length && marks[mi][0] <= s;
        const last = out[out.length - 1];
        if (last && !mark && !last.mark && last.style === style) last.text += text.slice(s, e);
        else out.push({ text: text.slice(s, e), style, mark });
    }
    if (cut) {
        const last = out[out.length - 1];
        if (last && !last.mark && last.style === null) last.text += '…';
        else out.push({ text: '…', style: null, mark: false });
    }
    return out;
}

/** Inputs for painting a note preview: path, scroll anchor line, and query terms. */
export interface PreviewPaintOptions {
    notePath: string;
    anchorLine: number | null;
    /** Optional 0-based inclusive end line of the matched chunk for passage refinement. */
    anchorEndLine?: number | null;
    /** Optional IDF-weighted passage terms to refine scroll anchor inside the chunk. */
    passageTerms?: PassageTerm[];
    terms: string[];
    /** When true, leading YAML front matter starts collapsed with an expand control. */
    collapseFrontmatter: boolean;
    /** Depth preset controlling how much of the note is rendered in the preview pane. */
    depth: TelescopePreviewDepth;
}

export interface PreviewAnchorInput {
    anchorLine: number | null;
    anchorEndLine?: number | null;
    passageTerms?: PassageTerm[];
    firstMarkLine: number;
    fm?: { from: number; toExclusive: number } | null;
    hideFm?: boolean;
}

/** Resolves the best 0-based preview scroll anchor line, refining chunk starts to the winning passage line. */
export function resolvePreviewAnchorLine(rawLines: string[], input: PreviewAnchorInput): number {
    if (rawLines.length === 0) return 0;
    const { fm, hideFm, passageTerms } = input;
    let anchor = input.anchorLine;
    if (anchor == null || anchor < 0 || anchor >= rawLines.length) {
        if (passageTerms && passageTerms.length > 0) {
            const bodyStart = hideFm && fm ? Math.min(fm.toExclusive, rawLines.length - 1) : 0;
            const rel = bestPassageLine(rawLines.slice(bodyStart).join('\n'), passageTerms);
            if (rel !== null) return Math.min(rawLines.length - 1, bodyStart + rel);
        }
        anchor = input.firstMarkLine >= 0 ? input.firstMarkLine : 0;
    } else if (passageTerms && passageTerms.length > 0) {
        const chunkStart = hideFm && fm && anchor >= fm.from && anchor < fm.toExclusive
            ? Math.min(fm.toExclusive, rawLines.length - 1)
            : anchor;
        const chunkEnd = input.anchorEndLine != null && input.anchorEndLine >= chunkStart
            ? Math.min(rawLines.length, input.anchorEndLine + 1)
            : Math.min(rawLines.length, chunkStart + 80);
        const rel = bestPassageLine(rawLines.slice(chunkStart, chunkEnd).join('\n'), passageTerms);
        if (rel !== null) anchor = chunkStart + rel;
    }
    if (hideFm && fm && anchor >= fm.from && anchor < fm.toExclusive) {
        anchor = Math.min(fm.toExclusive, rawLines.length - 1);
    }
    return anchor;
}

/** rAF-coalesced lightweight DOM preview of vault note text for the search modal. */
export class TelescopePreviewPane {
    private readonly scrollEl: HTMLElement;
    private readonly bodyEl: HTMLElement;
    private readonly texts = new Map<string, string>();
    private token = 0;
    private paintRaf: number | null = null;
    private pending: PreviewPaintOptions | null = null;
    private readonly readNote: (path: string) => Promise<string | null>;
    /** Session expand/collapse while collapseFrontmatter is ON; kept across note changes until clear(). */
    private frontmatterExpanded = false;
    private lastRender: { text: string; opts: PreviewPaintOptions } | null = null;

    /** Mounts the preview body inside scrollEl and stores the vault read callback. */
    constructor(
        scrollEl: HTMLElement,
        readNote: (path: string) => Promise<string | null>,
    ) {
        this.scrollEl = scrollEl;
        this.bodyEl = scrollEl.createDiv({ cls: 'seek-preview-body' });
        this.readNote = readNote;
    }

    /** Cancels pending paints and empties the preview DOM. */
    clear(): void {
        this.token++;
        if (this.paintRaf != null) {
            cancelAnimationFrame(this.paintRaf);
            this.paintRaf = null;
        }
        this.pending = null;
        this.frontmatterExpanded = false;
        this.lastRender = null;
        this.bodyEl.empty();
    }

    /** Coalesces preview repaints to the next animation frame. */
    schedulePaint(opts: PreviewPaintOptions): void {
        this.pending = opts;
        if (this.paintRaf != null) return;
        this.paintRaf = requestAnimationFrame(() => {
            this.paintRaf = null;
            const p = this.pending;
            this.pending = null;
            if (p) void this.paintNow(p);
        });
    }

    /** Updates the LRU cache of recently read note bodies. */
    private remember(path: string, text: string): void {
        this.texts.delete(path);
        this.texts.set(path, text);
        if (this.texts.size > CACHE_SIZE) {
            const first = this.texts.keys().next().value as string;
            this.texts.delete(first);
        }
    }

    /** Loads note text from cache or readNote and renders if the paint token is still current. */
    private async paintNow(opts: PreviewPaintOptions): Promise<void> {
        const token = ++this.token;
        let text = this.texts.get(opts.notePath);
        if (text === undefined) {
            let loaded: string | null;
            try {
                loaded = await this.readNote(opts.notePath);
            } catch {
                loaded = '';
            }
            if (token !== this.token) return;
            if (loaded === null) {
                this.bodyEl.empty();
                this.bodyEl.createDiv({ cls: 'seek-preview-empty', text: 'Note was moved or deleted' });
                this.lastRender = null;
                return;
            }
            text = loaded;
            this.remember(opts.notePath, text);
        } else {
            this.remember(opts.notePath, text);
        }
        if (token !== this.token) return;
        this.renderDom(text, opts);
    }

    /** Re-renders from the last loaded note (e.g. front matter expand/collapse). */
    private repaintLastDom(): void {
        if (!this.lastRender) return;
        this.renderDom(this.lastRender.text, this.lastRender.opts);
    }

    /** Builds capped classified preview DOM and scrolls to the anchor line or first query mark. */
    private renderDom(text: string, opts: PreviewPaintOptions): void {
        this.bodyEl.empty();
        if (!text) {
            this.bodyEl.createDiv({ cls: 'seek-preview-empty', text: 'No preview' });
            this.lastRender = null;
            return;
        }
        this.lastRender = { text, opts };

        const caps = telescopePreviewLimitsFor(opts.depth);
        const all = text.split('\n');
        const sliced = all.slice(0, caps.maxLines);
        const fm = frontmatterLineRange(sliced);
        const fmLineCount = fm ? fm.toExclusive - fm.from : 0;
        const hideFm = Boolean(
            fm && opts.collapseFrontmatter && !this.frontmatterExpanded,
        );

        if (fm && opts.collapseFrontmatter) {
            const expanded = this.frontmatterExpanded;
            const btn = this.bodyEl.createEl('button', {
                type: 'button',
                cls: 'seek-preview-frontmatter-toggle',
            });
            btn.setText(
                expanded
                    ? `▾ Front matter (${fmLineCount} lines)`
                    : `▸ Front matter (${fmLineCount} lines)`,
            );
            btn.addEventListener('click', () => {
                this.frontmatterExpanded = !this.frontmatterExpanded;
                this.repaintLastDom();
            });
        }

        const lines = classifyPreviewLines(sliced);
        const budget: PreviewBudget = { marks: caps.maxMarks, styles: caps.maxStyles };
        const segs = lines.map((l) =>
            segmentPreviewLine(l.text, opts.terms, budget, l.kind === 'code', caps),
        );
        const markLine = segs.findIndex((ss, idx) => {
            if (hideFm && fm && idx >= fm.from && idx < fm.toExclusive) return false;
            return ss.some((x) => x.mark);
        });
        const anchor = resolvePreviewAnchorLine(sliced, {
            anchorLine: opts.anchorLine,
            anchorEndLine: opts.anchorEndLine,
            passageTerms: opts.passageTerms,
            firstMarkLine: markLine,
            fm,
            hideFm,
        });
        const lazyFrom = Math.max(anchor, 0) + LAZY_MARGIN;
        let target: HTMLElement | null = null;
        for (let i = 0; i < lines.length; i++) {
            if (hideFm && fm && i >= fm.from && i < fm.toExclusive) continue;

            const line = lines[i];
            const inFm = fm !== null && i >= fm.from && i < fm.toExclusive;
            const cls = inFm
                ? 'seek-preview-line seek-preview-frontmatter'
                : line.kind === 'text'
                    ? 'seek-preview-line'
                    : `seek-preview-line seek-preview-${line.kind}`;
            const div = this.bodyEl.createDiv({ cls });
            if (i >= lazyFrom) div.addClass('seek-preview-lazy');
            if (line.text === '') div.appendText('\u200b');
            for (const s of segs[i]) {
                const host = s.style ? div.createSpan({ cls: `seek-preview-${s.style}` }) : div;
                if (s.mark) {
                    const m = host.createEl('mark', { cls: 'seek-preview-mark', text: s.text });
                    if (i === anchor && anchor === markLine) target ??= m;
                } else host.appendText(s.text);
            }
            if (i === anchor && anchor !== markLine) target = div;
        }
        if (all.length > caps.maxLines) {
            this.bodyEl.createDiv({ cls: 'seek-preview-line seek-preview-truncated', text: '… truncated' });
        }
        this.scrollEl.scrollTop = 0;
        target?.scrollIntoView({ block: 'start' });
    }
}
