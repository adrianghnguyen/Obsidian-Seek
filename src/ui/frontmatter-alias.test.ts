import { describe, it, expect } from 'vitest';
import {
    appendFrontmatterAlias,
    extractQueryAlias,
    hasFrontmatterAliasOrTitle,
} from './frontmatter-alias';

describe('extractQueryAlias', () => {
    it('strips Seek inline operators while preserving casing as written', () => {
        expect(extractQueryAlias('path:Notes/ Lakehouse Architecture')).toBe('Lakehouse Architecture');
        expect(extractQueryAlias('#data-eng tag:iceberg [status:todo] Apache Iceberg -deprecated')).toBe('Apache Iceberg');
        expect(extractQueryAlias('after:2026-01-01 before:2026-12-31   Quarterly   Review  ')).toBe('Quarterly Review');
    });

    it('unwraps matching outer quotes around the remaining phrase', () => {
        expect(extractQueryAlias('path:Notes/ "data lakehouse"')).toBe('data lakehouse');
        expect(extractQueryAlias('"Apache Iceberg"')).toBe('Apache Iceberg');
    });

    it('returns null for empty or operator-only queries', () => {
        expect(extractQueryAlias('')).toBeNull();
        expect(extractQueryAlias('   ')).toBeNull();
        expect(extractQueryAlias('path:Notes/ #work [status:done]')).toBeNull();
        expect(extractQueryAlias('""')).toBeNull();
    });
});

describe('hasFrontmatterAliasOrTitle', () => {
    it('matches basename and aliases case-insensitively', () => {
        expect(hasFrontmatterAliasOrTitle(['Iceberg'], 'apache iceberg', 'Apache Iceberg')).toBe('matches-title');
        expect(hasFrontmatterAliasOrTitle(['Iceberg'], 'iceberg', 'Apache Iceberg')).toBe('already-alias');
        expect(hasFrontmatterAliasOrTitle('Iceberg', 'ICEBERG', 'Apache Iceberg')).toBe('already-alias');
        expect(hasFrontmatterAliasOrTitle(['Iceberg'], 'lakehouse table', 'Apache Iceberg')).toBeNull();
    });
});

describe('appendFrontmatterAlias', () => {
    it('creates aliases array when missing or null', () => {
        const fm1: Record<string, unknown> = {};
        expect(appendFrontmatterAlias(fm1, 'lakehouse architecture', 'Apache Iceberg')).toBe('added');
        expect(fm1.aliases).toEqual(['lakehouse architecture']);

        const fm2: Record<string, unknown> = { aliases: null };
        expect(appendFrontmatterAlias(fm2, 'lakehouse architecture', 'Apache Iceberg')).toBe('added');
        expect(fm2.aliases).toEqual(['lakehouse architecture']);
    });

    it('normalizes scalar string aliases into an array on append', () => {
        const fm: Record<string, unknown> = { aliases: 'Iceberg' };
        expect(appendFrontmatterAlias(fm, 'lakehouse table', 'Apache Iceberg')).toBe('added');
        expect(fm.aliases).toEqual(['Iceberg', 'lakehouse table']);
    });

    it('appends to existing array without duplicating case-insensitively', () => {
        const fm: Record<string, unknown> = { aliases: ['Iceberg'] };
        expect(appendFrontmatterAlias(fm, 'iceberg', 'Apache Iceberg')).toBe('already-alias');
        expect(fm.aliases).toEqual(['Iceberg']);

        expect(appendFrontmatterAlias(fm, 'apache iceberg', 'Apache Iceberg')).toBe('matches-title');
        expect(fm.aliases).toEqual(['Iceberg']);

        expect(appendFrontmatterAlias(fm, 'Iceberg table format', 'Apache Iceberg')).toBe('added');
        expect(fm.aliases).toEqual(['Iceberg', 'Iceberg table format']);
    });
});
