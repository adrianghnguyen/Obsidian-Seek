import { describe, expect, it } from 'vitest';
import { checkObsidianSyncSidecarBlock } from './obsidian-sync-check';

function makeApp(overrides: {
    enabled?: boolean;
    vaultId?: string | null;
    allowTypes?: Set<string> | string[];
    ignoreFolders?: string[];
} = {}) {
    return {
        internalPlugins: {
            plugins: {
                sync: {
                    enabled: overrides.enabled ?? true,
                    instance: {
                        vaultId: overrides.vaultId === undefined ? 'vault-123' : overrides.vaultId,
                        filter: {
                            allowTypes: overrides.allowTypes ?? new Set(['image', 'audio', 'pdf', 'video', 'unsupported']),
                            ignoreFolders: overrides.ignoreFolders ?? [],
                        },
                    },
                },
            },
        },
    };
}

describe('checkObsidianSyncSidecarBlock', () => {
    it('returns null when Sync is absent, disabled, or not connected to a remote vault', () => {
        expect(checkObsidianSyncSidecarBlock(null, 'Seek Index')).toBeNull();
        expect(checkObsidianSyncSidecarBlock({}, 'Seek Index')).toBeNull();
        expect(checkObsidianSyncSidecarBlock(makeApp({ enabled: false }), 'Seek Index')).toBeNull();
        expect(checkObsidianSyncSidecarBlock(makeApp({ vaultId: null }), 'Seek Index')).toBeNull();
        expect(checkObsidianSyncSidecarBlock(makeApp({ vaultId: '' }), 'Seek Index')).toBeNull();
    });

    it('warns when Sync all other types ("unsupported") is disabled', () => {
        const res = checkObsidianSyncSidecarBlock(
            makeApp({ allowTypes: new Set(['image', 'audio', 'pdf', 'video']) }),
            'Seek Index',
        );
        expect(res?.reason).toBe('unsupported-disabled');
        expect(res?.message).toContain('Sync all other types');

        const resArr = checkObsidianSyncSidecarBlock(
            makeApp({ allowTypes: ['image', 'pdf'] }),
            'Seek Index',
        );
        expect(resArr?.reason).toBe('unsupported-disabled');
    });

    it('warns when Seek Index or a parent folder is excluded from Sync', () => {
        const exact = checkObsidianSyncSidecarBlock(
            makeApp({ ignoreFolders: ['Seek Index'] }),
            'Seek Index',
        );
        expect(exact?.reason).toBe('folder-ignored');
        expect(exact?.folder).toBe('Seek Index');

        const slashed = checkObsidianSyncSidecarBlock(
            makeApp({ ignoreFolders: ['/Seek Index/'] }),
            'Seek Index',
        );
        expect(slashed?.reason).toBe('folder-ignored');

        const parent = checkObsidianSyncSidecarBlock(
            makeApp({ ignoreFolders: ['shared'] }),
            'shared/Seek Index',
        );
        expect(parent?.reason).toBe('folder-ignored');
        expect(parent?.folder).toBe('shared');
    });

    it('returns null when Sync allows unsupported types and does not exclude the sidecar folder', () => {
        expect(checkObsidianSyncSidecarBlock(
            makeApp({ ignoreFolders: ['Seek Index Archive', 'Administrative'] }),
            'Seek Index',
        )).toBeNull();
    });
});
