import { describe, it, expect } from 'vitest';
import type { ChunkMeta } from '../types/types';
import { distinctQueryTerms, extractPropertiesText, MACHINERY_KEYS } from './bm25-text';

function mkMeta(properties: Record<string, string | string[]>): ChunkMeta {
    return {
        chunk_id: 'c1',
        title: 'Test Note',
        note_path: 'Notes/Test Note.md',
        heading_path: [],
        metadata: {
            tags: [],
            aliases: [],
            created: null,
            modified: null,
            properties,
        },
        start_line: 1,
        end_line: 10,
    };
}

describe('bm25-text — machinery & null filtering', () => {
    it('includes vault machinery keys in MACHINERY_KEYS (lowercased)', () => {
        for (const k of ['alias-helper-key', 'linter-yaml-title-alias', 'work-log', 'cover', 'localcover']) {
            expect(MACHINERY_KEYS.has(k)).toBe(true);
        }
    });

    it('extractPropertiesText drops literal null values and vault machinery keys', () => {
        const text = extractPropertiesText(mkMeta({
            description: 'null',
            location: 'NULL',
            'alias-helper-key': 'My Note.md',
            'linter-yaml-title-alias': 'My Note',
            'work-log': 'Weekly Work Log',
            cover: 'cover-id',
            localCover: 'local-cover-id',
            subtitle: 'PMBOK Guide',
            author: ['Project Management Institute'],
        }));
        expect(text).toBe('PMBOK Guide Project Management Institute');
    });
});

describe('bm25-text — distinctQueryTerms canonical-only', () => {
    it('does not inflate coverage denominator with derived glue/camelCase tokens', () => {
        // Hyphenated multi-word query: canonical tokens only (no bluegreen / writeauditpublish)
        const hyp = distinctQueryTerms('blue-green write-audit-publish');
        expect([...hyp].sort()).toEqual(['audit', 'blue', 'green', 'publish', 'write']);

        // CamelCase / alnum query: canonical token only (no derived split pieces inflating denominator)
        const camel = distinctQueryTerms('Quote2Cash Biller');
        expect([...camel].sort()).toEqual(['biller', 'quote2cash']);
    });
});
