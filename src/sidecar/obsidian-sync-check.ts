/**
 * Detect when Obsidian Sync's per-device selective sync settings prevent
 * Seek's shared sidecar folder (default `Seek Index/`) from syncing.
 *
 * Pure and defensive: Obsidian's internal Sync plugin API is undocumented, so
 * missing properties or non-Sync vaults always return null rather than throwing.
 */

export interface ObsidianSyncBlockWarning {
    reason: 'unsupported-disabled' | 'folder-ignored';
    folder?: string;
    message: string;
}

interface SyncFilterLike {
    allowTypes?: Set<string> | string[];
    ignoreFolders?: unknown;
}

interface SyncPluginLike {
    enabled?: boolean;
    instance?: {
        vaultId?: string | null;
        filter?: SyncFilterLike | null;
    } | null;
}

interface AppWithInternalPlugins {
    internalPlugins?: {
        plugins?: {
            sync?: SyncPluginLike;
        };
    };
}

function normalizeFolder(p: string): string {
    return p.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function hasUnsupportedType(allowTypes: Set<string> | string[] | undefined): boolean {
    if (!allowTypes) return true; // Unknown shape — avoid false positive.
    if (allowTypes instanceof Set) return allowTypes.has('unsupported');
    if (Array.isArray(allowTypes)) return allowTypes.includes('unsupported');
    return true;
}

export function checkObsidianSyncSidecarBlock(
    app: unknown,
    sidecarDir: string,
): ObsidianSyncBlockWarning | null {
    const syncPlugin = (app as AppWithInternalPlugins | null | undefined)?.internalPlugins?.plugins?.sync;
    if (!syncPlugin?.enabled || !syncPlugin.instance?.vaultId || !syncPlugin.instance.filter) {
        return null;
    }
    const { filter } = syncPlugin.instance;
    if (!hasUnsupportedType(filter.allowTypes)) {
        return {
            reason: 'unsupported-disabled',
            message: 'Obsidian Sync has “Sync all other types” turned off on this device — Seek Index/ files (.bin, .jsonl, .json) will not sync. Enable it in Settings → Sync → Selective sync.',
        };
    }
    const targetDir = normalizeFolder(sidecarDir);
    if (targetDir && Array.isArray(filter.ignoreFolders)) {
        for (const raw of filter.ignoreFolders) {
            if (typeof raw !== 'string') continue;
            const entry = normalizeFolder(raw);
            if (!entry) continue;
            if (targetDir === entry || targetDir.startsWith(`${entry}/`)) {
                return {
                    reason: 'folder-ignored',
                    folder: entry,
                    message: `Obsidian Sync is excluding “${entry}” on this device — ${targetDir}/ will not sync. Remove it from Settings → Sync → Excluded folders.`,
                };
            }
        }
    }
    return null;
}
