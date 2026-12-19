// T2 piped-wikilink pair mining (synonyms v2 Stage 1).
// A piped link `[[Query Understanding|QU]]` is the vault author declaring,
// in context, that "Query Understanding" is called "QU".
//
// Mined from `app.metadataCache`: zero storage, zero reindex, no schema bump.
// PIPEDNESS RULE: Obsidian's LinkCache populates `displayText` for EVERY link
// shape — a plain `[[Note]]` gets displayText === link, a non-piped anchor
// link gets "Note > Heading". A link is piped IFF `original.includes("|")`.
//
// This module stays obsidian-TYPE-only so synonyms.ts can consume LinkPairCount
// while remaining Tier-1 pure, and without import cycles with search.ts.

import type { App } from 'obsidian';

export interface LinkPairCount {
    target: string;
    display: string;
    count: number;
}

export interface RawLink {
    link: string;
    displayText?: string;
    original: string;
}

type MetadataCacheReach = {
    getFileCache?: (file: unknown) => { links?: RawLink[] } | null | undefined;
};

// Link target -> note basename: drop the #heading/^block anchor, then the folder path.
export function normalizeLinkTarget(link: string): string {
    const noAnchor = link.split(/[#^]/, 1)[0];
    const segs = noAnchor.split('/');
    return (segs[segs.length - 1] ?? '').trim();
}

export function extractPipedPairs(links: RawLink[]): LinkPairCount[] {
    const acc = new Map<string, LinkPairCount>();
    for (const l of links) {
        if (!l.original.includes('|')) continue;
        const display = (l.displayText ?? '').trim();
        const target = normalizeLinkTarget(l.link);
        if (!display || !target) continue;
        if (display.toLowerCase() === target.toLowerCase()) continue;
        const key = `${target.toLowerCase()}\u0000${display}`;
        const hit = acc.get(key);
        if (hit) hit.count++;
        else acc.set(key, { target, display, count: 1 });
    }
    return [...acc.values()];
}

export function aggregateLinkPairs(perFile: Iterable<LinkPairCount[]>): LinkPairCount[] {
    const acc = new Map<string, LinkPairCount>();
    for (const pairs of perFile) {
        for (const p of pairs) {
            const key = `${p.target.toLowerCase()}\u0000${p.display}`;
            const hit = acc.get(key);
            if (hit) hit.count += p.count;
            else acc.set(key, { ...p });
        }
    }
    return [...acc.values()];
}

export function mineLinkPairsByPath(
    app: App,
    includePath: (path: string) => boolean,
): Map<string, LinkPairCount[]> {
    const out = new Map<string, LinkPairCount[]>();
    const mc = app.metadataCache as unknown as MetadataCacheReach;
    if (typeof mc.getFileCache !== 'function') return out;
    for (const f of app.vault.getMarkdownFiles()) {
        if (!includePath(f.path)) continue;
        const links = mc.getFileCache(f)?.links;
        if (!links || links.length === 0) continue;
        const pairs = extractPipedPairs(links);
        if (pairs.length > 0) out.set(f.path, pairs);
    }
    return out;
}

export function mineLinkPairsForPaths(
    app: App,
    includePath: (path: string) => boolean,
    paths: Iterable<string>,
): Map<string, LinkPairCount[]> {
    const out = new Map<string, LinkPairCount[]>();
    const mc = app.metadataCache as unknown as MetadataCacheReach;
    if (typeof mc.getFileCache !== 'function') return out;
    for (const path of paths) {
        if (!path.endsWith('.md') || !includePath(path)) continue;
        const f = app.vault.getAbstractFileByPath(path);
        if (!f) continue;
        const links = mc.getFileCache(f)?.links;
        if (!links || links.length === 0) continue;
        const pairs = extractPipedPairs(links);
        if (pairs.length > 0) out.set(path, pairs);
    }
    return out;
}
