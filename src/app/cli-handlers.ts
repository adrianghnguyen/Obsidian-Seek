/**
 * @file cli-handlers.ts
 * @module CliHandlers
 *
 * ## Responsibilities
 * Headless CLI bridge exposing Seek search and navigation to the `obsidian-cli` IPC interface:
 * - `seek:search`: Runs semantic hybrid search, returning structured JSON or human-readable text.
 *   Supports recency overrides (`recencyWeight`, `recencyHalflife`) and candidate limits.
 * - `seek:open`: Searches the vault and opens the top (or Nth ranked) hit in the active or target
 *   pane (`tab`, `split`, `window`), navigating directly to the matched heading anchor if present.
 * - `seek:insert-link`: Searches the vault and inserts a markdown link (`[[note#heading|alias]]`)
 *   at the current cursor position in the active Markdown editor.
 *
 * ## Order Dependencies & Lifecycle
 * - **Dependency tier**: Host Integration / Interface Adapter.
 * - **Registration**: Mounted in `SeekPlugin.onload()` via `registerSeekCliHandlers(this)`.
 * - **Serial Execution Invariant**:
 *   - Obsidian's CLI IPC uses a single, serial message queue. CLI commands MUST NOT be executed
 *     concurrently or pipelined without waiting for earlier commands to finish.
 * - **Query / Indexing Coordination**:
 *   - Calls `host.cliSearchGateMessage()` to verify the search index is warm and ready before querying.
 *   - Queries are wrapped in `host.withQueryInFlight()`, which signals `PluginSchedulerManager`
 *     to defer background incremental flushes while a CLI query is actively executing.
 */

import type { App } from 'obsidian';
import { TFile } from 'obsidian';
import type { SeekSettings, ScoredChunk, SearchEntry } from '../types/types';
import type { SearchOrchestrator, RecencyOverride, ExperimentOverride } from '../search/search';
import type { Bm25fKnobs } from '../search/bm25f';
import { parsePaneType, type OpenTarget } from './open-target';
import {
    buildNoteLink,
    insertLinkInEditor,
    isInsertableMarkdownFile,
    resolveInsertLinkAlias,
    resolveInsertLinkSubpath,
} from './insert-link';
import { CLI_SEARCH_WARMING } from '../ui/index-notice';

/**
 * Ensure the resident search frame and BM25 cache are warm before headless CLI
 * queries run. `orchestrator.search()` intentionally skips `ensureFrame()` so
 * interactive modal keystrokes stay non-blocking; headless CLI callers already
 * block on `ensureModelLoaded()` and must not silently fall back to cold-frame
 * `totalChunks: 0` results when the IDB store is populated.
 */
async function ensureCliCachesWarm(orchestrator: SearchOrchestrator): Promise<void> {
    if (typeof orchestrator.warmCaches !== 'function') return;
    const hasFrame = typeof orchestrator.hasSearchableFrame === 'function'
        ? orchestrator.hasSearchableFrame()
        : true;
    const hasBm25 = typeof orchestrator.hasBm25Cache === 'function'
        ? orchestrator.hasBm25Cache()
        : true;
    if (!hasFrame || !hasBm25) {
        await orchestrator.warmCaches('cli-search');
    }
}

export interface SeekCliHost {
    app: App;
    settings: SeekSettings;
    orchestrator: SearchOrchestrator | null;
    cliSearchGateMessage(): Promise<string | null>;
    withQueryInFlight<T>(work: () => Promise<T>): Promise<T>;
    ensureModelLoaded(): Promise<void>;
    openIndexedFile(file: TFile, hit: { heading_path?: string[] }, target: OpenTarget): Promise<void>;
    registerCliHandler?: (
        id: string,
        description: string,
        params: Record<string, { value?: string; description: string; required: boolean }>,
        handler: (args: Record<string, string | boolean | undefined>) => Promise<string>,
    ) => void;
}

/**
 * Registers headless CLI query handlers:
 * - `seek:search query="..." [limit=N] [format=text|json] [recencyWeight=ε] [recencyHalflife=days]`
 * - `seek:open query="..." [paneType=tab|split|window] [rank=N]`
 * - `seek:insert-link query="..." [rank=N] [alias=text] [heading=true|false]`
 */
export function registerSeekCliHandlers(host: SeekCliHost): void {
    const registerCliHandler = (host as unknown as {
        registerCliHandler?: (
            id: string,
            description: string,
            params: Record<string, { value?: string; description: string; required: boolean }>,
            handler: (args: Record<string, string | boolean | undefined>) => Promise<string>,
        ) => void;
    }).registerCliHandler;

    if (typeof registerCliHandler !== 'function') {
        return;
    }

    registerCliHandler.call(
        host,
        'seek:search',
        'Seek on-device semantic search (hybrid BM25 + dense embeddings + recency)',
        {
            query: { value: '<text>', description: 'Search query (supports inline filters: #tag, tag:, path:, [k:v], dates)', required: true },
            limit: { value: '<n>', description: 'Max results (default: 10)', required: false },
            format: { value: 'text|json', description: 'Output format (default: text — readable list; json for programmatic use)', required: false },
            recencyWeight: { value: '<ε>', description: 'Override recency weight ε for THIS query only (additive; default 0.02). Not persisted — for scrobbling recency configs.', required: false },
            recencyHalflife: { value: '<days>', description: 'Override recency half-life in days for THIS query only (default 180). Not persisted.', required: false },
            synv2: { value: 'true|false', description: 'Override synonyms v2 (phrase-trigger expansion) for THIS query only. Not persisted.', required: false },
            bm25f: { value: 'true|false', description: 'Override the lexical model for THIS query only: true = BM25F, false = legacy per-field-sum BM25. Not persisted.', required: false },
            title: { value: '<w>', description: 'BM25F title weight for THIS query only (0–20; default 10). Not persisted.', required: false },
            aliases: { value: '<w>', description: 'BM25F aliases weight for THIS query only (0–12; default 6). Not persisted.', required: false },
            props: { value: '<w>', description: 'BM25F properties weight for THIS query only (0–10; default 4). Not persisted.', required: false },
            body: { value: '<w>', description: 'BM25F body (content; tags + headings follow) weight for THIS query only (0–4; default 1). Not persisted.', required: false },
            k1: { value: '<k1>', description: 'BM25F k1 saturation for THIS query only (0.5–10; default 5). Not persisted.', required: false },
        },
        async (args: Record<string, string | boolean | undefined>): Promise<string> => {
            const query = typeof args.query === 'string' ? args.query : '';
            const asJson = args.format === 'json';
            const fail = (msg: string): string =>
                asJson ? JSON.stringify({ error: msg, results: [] }) : `Seek error: ${msg}`;

            if (!query) return fail('query is required');
            const orchestrator = host.orchestrator;
            if (!orchestrator) return fail('Seek not initialized — plugin still loading');

            const gate = await host.cliSearchGateMessage();
            const warming = gate === CLI_SEARCH_WARMING;
            if (gate && !warming) return asJson ? JSON.stringify({ error: gate, results: [], ready: false }) : gate;
            if (asJson && warming) return JSON.stringify({ error: gate, results: [], ready: false, warming: true });

            const parsedLimit = typeof args.limit === 'string' ? parseInt(args.limit, 10) : NaN;
            const topK = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 10;

            const ovEps = typeof args.recencyWeight === 'string' ? parseFloat(args.recencyWeight) : NaN;
            const ovHl = typeof args.recencyHalflife === 'string' ? parseFloat(args.recencyHalflife) : NaN;
            const recencyOverride: RecencyOverride | undefined =
                (Number.isFinite(ovEps) && ovEps >= 0) || (Number.isFinite(ovHl) && ovHl > 0)
                    ? {
                          ...(Number.isFinite(ovEps) && ovEps >= 0 ? { epsilon: ovEps } : {}),
                          ...(Number.isFinite(ovHl) && ovHl > 0 ? { halfLifeDays: ovHl } : {}),
                      }
                    : undefined;
            const flag = (v: unknown): boolean | undefined =>
                v === 'true' || v === true ? true : v === 'false' || v === false ? false : undefined;
            const synv2 = flag(args.synv2);
            const num = (v: unknown): number | undefined => {
                const x = typeof v === 'string' ? parseFloat(v) : NaN;
                return Number.isFinite(x) ? x : undefined;
            };
            const knobs: Partial<Bm25fKnobs> = {};
            for (const [arg, key] of [['title', 'title'], ['aliases', 'aliases'], ['props', 'properties'], ['body', 'body'], ['k1', 'k1']] as const) {
                const x = num(args[arg]);
                if (x !== undefined) knobs[key] = x;
            }
            const hasKnobs = Object.keys(knobs).length > 0;
            const bm25f = flag(args.bm25f) ?? (hasKnobs ? true : undefined);
            const expOverride: ExperimentOverride | undefined =
                synv2 !== undefined || bm25f !== undefined
                    ? {
                          ...(synv2 !== undefined ? { synonymsV2: synv2 } : {}),
                          ...(bm25f !== undefined ? { bm25f } : {}),
                          ...(hasKnobs ? { bm25fKnobs: knobs } : {}),
                      }
                    : undefined;

            try {
                const run = warming
                    ? async (): Promise<{ results: ScoredChunk[]; entry: SearchEntry | null }> => ({
                        results: (await orchestrator.searchLexicalOnly(query, topK)).results,
                        entry: null,
                    })
                    : async (): Promise<{ results: ScoredChunk[]; entry: SearchEntry | null }> => {
                        return host.withQueryInFlight(async () => {
                            await host.ensureModelLoaded();
                            await ensureCliCachesWarm(orchestrator);
                            return orchestrator.search(query, topK, recencyOverride, undefined, undefined, expOverride);
                        });
                    };

                const { results, entry } = await run();
                const mapped = results.map(r => ({
                    path: r.note_path,
                    title: r.displayTitle ?? r.title,
                    score: r.score,
                    excerpt: r.snippet ?? '',
                }));
                if (asJson) {
                    const payload: Record<string, unknown> = { results: mapped, query, count: mapped.length };
                    if (warming) {
                        payload.warming = CLI_SEARCH_WARMING;
                        payload.ready = false;
                    } else if (entry) {
                        payload.nameEarlyPainted = entry.nameEarlyPainted;
                        payload.namePartialMs = entry.namePartialMs;
                    }
                    return JSON.stringify(payload);
                }

                if (results.length === 0) return `Seek · "${query}" · no results`;

                const INDENT = ' '.repeat(11);
                const lines: string[] = [
                    `Seek · "${query}" · ${results.length} result${results.length === 1 ? '' : 's'}`,
                    '',
                ];
                results.forEach((r, i) => {
                    lines.push(`${String(i + 1).padStart(2, ' ')}  ${r.score.toFixed(3)}  ${r.note_path}`);
                    const excerpt = (r.snippet ?? '').replace(/\s+/g, ' ').trim();
                    if (excerpt) lines.push(`${INDENT}${excerpt.length > 160 ? excerpt.slice(0, 159) + '…' : excerpt}`);
                    lines.push('');
                });
                return lines.join('\n').replace(/\n+$/, '');
            } catch (err) {
                return fail(err instanceof Error ? err.message : String(err));
            }
        },
    );

    registerCliHandler.call(
        host,
        'seek:open',
        'Seek search and open a result in the active tab, new tab, or split pane',
        {
            query: { value: '<text>', description: 'Search query (supports inline filters: #tag, tag:, path:, [k:v], dates)', required: true },
            paneType: { value: 'tab|split|window', description: 'Pane to open in (default: active tab)', required: false },
            rank: { value: '<n>', description: '1-based result rank to open (default: 1)', required: false },
        },
        async (args: Record<string, string | boolean | undefined>): Promise<string> => {
            const query = typeof args.query === 'string' ? args.query : '';
            if (!query) return 'Seek error: query is required';
            const orchestrator = host.orchestrator;
            if (!orchestrator) return 'Seek error: Seek not initialized — plugin still loading';

            const gate = await host.cliSearchGateMessage();
            if (gate) return gate;

            const parsedRank = typeof args.rank === 'string' ? parseInt(args.rank, 10) : NaN;
            const rank = Number.isFinite(parsedRank) && parsedRank > 0 ? parsedRank : 1;
            const target = parsePaneType(typeof args.paneType === 'string' ? args.paneType : undefined);

            try {
                const { results } = await host.withQueryInFlight(async () => {
                    await host.ensureModelLoaded();
                    await ensureCliCachesWarm(orchestrator);
                    return orchestrator.search(query, rank);
                });
                const hit = results[rank - 1];
                if (!hit) return `Seek error: no result at rank ${rank} for "${query}"`;
                const file = host.app.vault.getAbstractFileByPath(hit.note_path);
                if (!(file instanceof TFile)) return `Seek error: result not on disk (${hit.note_path})`;
                await host.openIndexedFile(file, hit, target);
                return hit.note_path;
            } catch (err) {
                return `Seek error: ${err instanceof Error ? err.message : String(err)}`;
            }
        },
    );

    registerCliHandler.call(
        host,
        'seek:insert-link',
        'Seek search and insert a link to a result at the active editor cursor',
        {
            query: { value: '<text>', description: 'Search query (supports inline filters: #tag, tag:, path:, [k:v], dates)', required: true },
            rank: { value: '<n>', description: '1-based result rank to link (default: 1)', required: false },
            alias: { value: '<text>', description: 'Optional link display text ([[note|alias]])', required: false },
            heading: { value: '<true|false>', description: 'Include #heading for section hits (default: setting)', required: false },
        },
        async (args: Record<string, string | boolean | undefined>): Promise<string> => {
            const query = typeof args.query === 'string' ? args.query : '';
            if (!query) return 'Seek error: query is required';
            const orchestrator = host.orchestrator;
            if (!orchestrator) return 'Seek error: Seek not initialized — plugin still loading';

            const gate = await host.cliSearchGateMessage();
            if (gate) return gate;

            const parsedRank = typeof args.rank === 'string' ? parseInt(args.rank, 10) : NaN;
            const rank = Number.isFinite(parsedRank) && parsedRank > 0 ? parsedRank : 1;
            const explicitAlias = typeof args.alias === 'string' && args.alias.trim()
                ? args.alias.trim()
                : undefined;
            const alias = resolveInsertLinkAlias(explicitAlias);
            const headingArg = args.heading;
            const subpathSettings = headingArg === true || headingArg === 'true'
                ? { insertLinkIncludeHeading: true as const }
                : headingArg === false || headingArg === 'false'
                    ? { insertLinkIncludeHeading: false as const }
                    : host.settings;

            try {
                const { results } = await host.withQueryInFlight(async () => {
                    await host.ensureModelLoaded();
                    await ensureCliCachesWarm(orchestrator);
                    return orchestrator.search(query, rank);
                });
                const hit = results[rank - 1];
                if (!hit) return `Seek error: no result at rank ${rank} for "${query}"`;
                const file = host.app.vault.getAbstractFileByPath(hit.note_path);
                if (!(file instanceof TFile) || !isInsertableMarkdownFile(file)) {
                    return `Seek error: result is not a markdown note (${hit.note_path})`;
                }
                const link = buildNoteLink(host.app, file, {
                    subpath: resolveInsertLinkSubpath(hit.heading_path, subpathSettings),
                    alias,
                });
                const inserted = insertLinkInEditor(host.app, link);
                if (!inserted.ok) return `Seek error: ${inserted.reason}`;
                return link;
            } catch (err) {
                return `Seek error: ${err instanceof Error ? err.message : String(err)}`;
            }
        },
    );
}
