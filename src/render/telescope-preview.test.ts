import { describe, expect, it } from 'vitest';
import {
    classifyPreviewLines,
    frontmatterLineRange,
    resolvePreviewAnchorLine,
    segmentPreviewLine,
    telescopePreviewLimitsFor,
    TELESCOPE_PREVIEW_LIMITS,
    telescopeQueryTerms,
    MAX_LINE_CHARS,
} from './telescope-preview';
import { buildPassageTerms } from './passage';

const seg = (text: string, style: 'link' | 'tag' | null = null, mark = false) => ({
    text,
    style,
    mark,
});

describe('telescope-preview', () => {
    it('telescopeQueryTerms drops short tokens and dedupes', () => {
        expect(telescopeQueryTerms('Data  data  a  -skip')).toEqual(['data']);
    });

    it('telescopePreviewLimitsFor resolves presets and falls back to large', () => {
        expect(telescopePreviewLimitsFor('compact')).toEqual(TELESCOPE_PREVIEW_LIMITS.compact);
        expect(telescopePreviewLimitsFor('standard')).toEqual(TELESCOPE_PREVIEW_LIMITS.standard);
        expect(telescopePreviewLimitsFor('large')).toEqual(TELESCOPE_PREVIEW_LIMITS.large);
        expect(telescopePreviewLimitsFor('missing' as 'compact').maxLines).toBe(
            TELESCOPE_PREVIEW_LIMITS.large.maxLines,
        );
    });

    it('frontmatterLineRange detects leading YAML blocks', () => {
        expect(frontmatterLineRange(['# no fm'])).toBeNull();
        expect(frontmatterLineRange(['---', 'title: x', '---', 'body'])).toEqual({
            from: 0,
            toExclusive: 3,
        });
        expect(frontmatterLineRange(['---', 'open only'])).toBeNull();
    });

    it('classifyPreviewLines handles headings and fenced code', () => {
        const lines = ['# Title', '## Sub', '```js', '# not heading', '```', 'plain'];
        expect(classifyPreviewLines(lines)).toEqual([
            { kind: 'h1', text: 'Title' },
            { kind: 'h2', text: 'Sub' },
            { kind: 'code', text: '```js' },
            { kind: 'code', text: '# not heading' },
            { kind: 'code', text: '```' },
            { kind: 'text', text: 'plain' },
        ]);
    });

    it('segmentPreviewLine splits links, tags, and marks', () => {
        const budget = { marks: 200, styles: 2000 };
        const parts = segmentPreviewLine('See [[Note]] and #tag for data', ['data', 'tag'], budget, false);
        expect(parts[0]).toEqual(seg('See '));
        expect(parts[1]).toEqual(seg('[[Note]]', 'link'));
        expect(parts.some(p => p.style === 'tag' && p.mark && p.text === 'tag')).toBe(true);
        expect(parts.some(p => !p.style && p.mark && p.text === 'data')).toBe(true);
    });

    it('segmentPreviewLine prefers longest term and respects mark budget', () => {
        const budget = { marks: 1, styles: 2000 };
        const out = segmentPreviewLine('database base', ['data', 'database', 'base'], budget, false);
        expect(out.some(s => s.mark && s.text.toLowerCase() === 'database')).toBe(true);
        expect(budget.marks).toBe(0);
    });

    it('segmentPreviewLine truncates very long lines at MAX_LINE_CHARS', () => {
        const long = 'x'.repeat(MAX_LINE_CHARS + 10);
        const budget = { marks: 200, styles: 2000 };
        const out = segmentPreviewLine(long, [], budget, true);
        const joined = out.map(s => s.text).join('');
        expect(joined.endsWith('…')).toBe(true);
        expect(joined.length).toBeLessThanOrEqual(MAX_LINE_CHARS + 1);
    });

    it('telescopeQueryTerms strips English stopwords (with all-stopword fallback) and folds diacritics', () => {
        expect(telescopeQueryTerms('bread not rising in the kitchen')).toEqual(['bread', 'rising', 'kitchen']);
        expect(telescopeQueryTerms('the will')).toEqual(['the', 'will']);
        expect(telescopeQueryTerms('Café')).toContain('cafe');
    });

    it('segmentPreviewLine uses word-boundary matching so short terms do not match mid-word', () => {
        const budget = { marks: 200, styles: 2000 };
        const out = segmentPreviewLine('Files are grouped up in finding rain', ['up', 'in', 'rain'], budget, false);
        const marked = out.filter(s => s.mark).map(s => s.text.toLowerCase());
        // Must mark whole-word "up", "in", "rain" — NOT "up" inside "grouped" or "in" inside "finding".
        expect(marked).toEqual(['up', 'in', 'rain']);
    });

    it('resolvePreviewAnchorLine refines chunk start_line to the winning passage line inside the chunk', () => {
        const lines = [
            '---',
            'title: Billing',
            '---',
            '# Billing',
            'Intro line 1',
            'Intro line 2',
            '## Webhooks',
            'Opening overview line',
            'More filler text',
            'Even more filler text',
            '- Webhook retries:',
            '  - Exponential backoff up to 5 attempts',
        ];
        const passageTerms = buildPassageTerms('webhook backoff', () => 0);
        const anchor = resolvePreviewAnchorLine(lines, {
            anchorLine: 6,
            anchorEndLine: 11,
            passageTerms,
            firstMarkLine: 6,
            fm: { from: 0, toExclusive: 3 },
            hideFm: true,
        });
        expect(anchor).toBe(10); // "- Webhook retries:" line inside the chunk, not chunk top (6)
    });
});
