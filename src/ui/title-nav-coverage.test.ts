// Unit tests for titleNavCoverage (search-modal.ts) — the accessor that recovers
// [0,1] title COVERAGE from the WEIGHTED title_boost signal the ranker stores
// (title_boost = navTitleBoost · coverage, fusion.ts titleMatchBoost).
//
// It backs two surfaces: the debug score row's `title 0.00` figure, and the
// TITLE_NAV_COVERAGE_MIN gate that decides whether a click opens the note at its
// top (and, via seek:insert-link, whether a link targets [[Note]] or [[Note#Section]]).

import { describe, it, expect } from 'vitest';
import {
    titleNavCoverage,
    shouldUseTitleNav,
    resolveModalSnippet,
    resolveChunkTargetLine,
} from './search-modal';
import { buildPassageTerms } from '../render/passage';
import type { ScoredChunk } from '../types/types';

// Only ranking_signals.title_boost is read; the rest is scaffolding.
function chunk(titleBoost: number): ScoredChunk {
    return {
        chunk_id: 'c1',
        note_path: 'Note.md',
        content: '',
        score: 0,
        ranking_signals: {
            dense: 0, bm25: 0, hybrid: 0, recency: 0,
            title_boost: titleBoost,
            denseRaw: 0,
        },
    } as unknown as ScoredChunk;
}

describe('titleNavCoverage', () => {
    it('divides the weight back out to recover coverage', () => {
        // navTitleBoost 0.5 · coverage 0.4 = 0.2 stored → 0.4 recovered.
        expect(titleNavCoverage(chunk(0.2), 0.5)).toBeCloseTo(0.4, 10);
        // A full known-item title match round-trips to exactly 1.
        expect(titleNavCoverage(chunk(0.5), 0.5)).toBeCloseTo(1, 10);
        expect(titleNavCoverage(chunk(0.8), 0.8)).toBeCloseTo(1, 10);
    });

    it('returns 0 — never NaN — when the title bonus is Off', () => {
        // THE GUARD THIS FILE EXISTS FOR. With navTitleBoost 0, titleMatchBoost stores
        // `0 * coverage` = 0, so an unguarded divide is 0/0 = NaN and the score row
        // renders the literal string "title NaN" on every result. The `> 0` guard in
        // titleNavCoverage is load-bearing; do not "simplify" it to a bare division.
        const off = titleNavCoverage(chunk(0), 0);
        expect(Number.isNaN(off)).toBe(false);
        expect(off).toBe(0);
        expect(off.toFixed(2)).toBe('0.00');
    });

    it('reports no coverage for a chunk whose title did not match', () => {
        // titleMatchBoost gates on FULL query coverage, so a partial match stores 0.
        expect(titleNavCoverage(chunk(0), 0.5)).toBe(0);
    });
});

describe('shouldUseTitleNav — multi-word section hits jump to matched section instead of top', () => {
    function makeResult(overrides: Partial<ScoredChunk>): ScoredChunk {
        return {
            chunk_id: 'c1',
            title: 'Spreedly Billing',
            note_path: 'Spreedly/Spreedly Billing.md',
            content: 'Intro text',
            heading_path: [],
            metadata: { tags: [], aliases: [], created: null, modified: null, properties: {} },
            start_line: 1,
            end_line: 10,
            score: 1.0,
            ranking_signals: {
                dense: 0.8,
                bm25: 0.3,
                hybrid: 0.72,
                recency: 0,
                title_boost: 0.5,
                denseRaw: 0.6,
            },
            ...overrides,
        };
    }

    it('keeps title-nav scroll-to-top for single-word or root-chunk title matches', () => {
        expect(shouldUseTitleNav(makeResult({ heading_path: ['Details'], content: 'spreedly details' }), 0.5, 'spreedly')).toBe(true);
        expect(shouldUseTitleNav(makeResult({ heading_path: [], content: 'spreedly billing overview' }), 0.5, 'spreedly billing')).toBe(true);
    });

    it('disables title-nav scroll-to-top when a multi-word query hits a deeper section body', () => {
        const deep = makeResult({
            heading_path: ['Reconciliation'],
            start_line: 45,
            end_line: 80,
            content: 'Reconciling spreedly billing discrepancies with Orb invoices.',
            ranking_signals: { dense: 0.85, bm25: 0.4, hybrid: 0.78, recency: 0, title_boost: 0.5, denseRaw: 0.7 },
        });
        expect(shouldUseTitleNav(deep, 0.5, 'spreedly billing')).toBe(false);
    });
});

describe('resolveModalSnippet — reuses real-IDF r.snippet or recomputes with live IDF', () => {
    const content =
        'Spreedly notes and spreedly architecture overview for the team.\n' +
        'Webhook reconciliation failed due to idempotency key mismatch.';

    it('reuses precomputed r.snippet when not expanded and exactTextSearch is false', () => {
        const res = resolveModalSnippet(
            { content, snippet: 'precomputed IDF snippet' },
            'spreedly idempotency',
            false,
            200,
            200,
            () => 0,
        );
        expect(res).toBe('precomputed IDF snippet');
    });

    it('uses live IDF when recomputing (e.g. expanded snippet) so rare terms beat common vault terms', () => {
        const idfOf = (t: string): number => (t === 'idempotency' ? 0.005 : 0.8);
        const res = resolveModalSnippet(
            { content, snippet: 'short' },
            'spreedly idempotency',
            false,
            80,
            200,
            idfOf,
        );
        expect(res).toContain('idempotency');
    });
});

describe('resolveChunkTargetLine — refines open scroll target to winning passage line inside chunk', () => {
    it('returns the 0-based line of the winning passage within [start_line-1, end_line]', () => {
        const fileContent = [
            '---',
            'title: Billing',
            '---',
            '# Billing',
            'Line 5 filler',
            'Line 6 filler',
            'Line 7 filler',
            'Line 8: Webhook reconciliation retries with exponential backoff.',
            'Line 9 trailing',
        ].join('\n');
        const terms = buildPassageTerms('webhook backoff', () => 0);
        expect(resolveChunkTargetLine(fileContent, 4, 9, terms)).toBe(7); // 0-based index of Line 8
        expect(resolveChunkTargetLine(fileContent, 4, 9, buildPassageTerms('absent', () => 0))).toBe(3); // falls back to start_line - 1
    });
});
