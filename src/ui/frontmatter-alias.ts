// Pure helpers for turning the active search query into a frontmatter alias
// and deduplicating/appending it onto a note's YAML `aliases` property.

import { parseQuery } from '../search/query-parser';

/**
 * Strip Seek inline search operators (`path:`, `tag:`, `#tag`, `[key:value]`,
 * `after:`, `before:`, `-negation`), unwrap outer double quotes if present,
 * collapse whitespace, and preserve the user's casing as written.
 */
export function extractQueryAlias(rawQuery: string): string | null {
    const trimmed = rawQuery.trim();
    if (!trimmed) return null;
    let cleaned = parseQuery(trimmed).cleanedQuery.replace(/\s+/g, ' ').trim();
    if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
        cleaned = cleaned.slice(1, -1).trim();
    }
    return cleaned.length > 0 ? cleaned : null;
}

export type AliasAddOutcome = 'added' | 'already-alias' | 'matches-title';
export type ExistingAliasMatch = 'matches-title' | 'already-alias';

function normalizeAliasStrings(raw: unknown): string[] {
    if (Array.isArray(raw)) {
        return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        return [raw.trim()];
    }
    return [];
}

/**
 * Check whether `candidate` already matches the note's basename or any existing
 * alias (case-insensitively, matching Obsidian's alias lookup semantics).
 */
export function hasFrontmatterAliasOrTitle(
    aliases: unknown,
    candidate: string,
    basename: string,
): ExistingAliasMatch | null {
    const needle = candidate.trim().toLowerCase();
    if (!needle) return null;
    if (basename.trim().toLowerCase() === needle) return 'matches-title';
    const existing = normalizeAliasStrings(aliases);
    if (existing.some(a => a.trim().toLowerCase() === needle)) return 'already-alias';
    return null;
}

/**
 * Mutate `fm.aliases` (via `app.fileManager.processFrontMatter`) to append
 * `alias` unless it already exists case-insensitively or matches `basename`.
 */
export function appendFrontmatterAlias(
    fm: Record<string, unknown>,
    alias: string,
    basename: string,
): AliasAddOutcome {
    const clean = alias.trim();
    const existingMatch = hasFrontmatterAliasOrTitle(fm.aliases, clean, basename);
    if (existingMatch) return existingMatch;

    if (Array.isArray(fm.aliases)) {
        fm.aliases.push(clean);
    } else if (typeof fm.aliases === 'string' && fm.aliases.trim().length > 0) {
        fm.aliases = [fm.aliases.trim(), clean];
    } else {
        fm.aliases = [clean];
    }
    return 'added';
}
