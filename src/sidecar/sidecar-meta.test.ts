import { describe, it, expect } from 'vitest';
import type { DataAdapter } from 'obsidian';
import { readDeviceMeta, writeDeviceMeta, metaAccepts, type SidecarMeta } from './sidecar-meta';
import { SIDECAR_FORMAT } from './sidecar';

function memAdapter(): DataAdapter {
    const files = new Map<string, string>();
    return {
        exists: async (p: string) => files.has(p),
        read: async (p: string) => {
            const v = files.get(p);
            if (v === undefined) throw new Error(`ENOENT ${p}`);
            return v;
        },
        write: async (p: string, data: string) => { files.set(p, data); },
        rename: async (from: string, to: string) => {
            const v = files.get(from);
            if (v === undefined) throw new Error(`ENOENT ${from}`);
            files.delete(from);
            files.set(to, v);
        },
        remove: async (p: string) => { files.delete(p); },
    } as unknown as DataAdapter;
}

describe('sidecar-meta promptVersion round-trip & gating', () => {
    const DIR = 'Seek Index';
    const BASE: SidecarMeta = {
        format: SIDECAR_FORMAT,
        modelId: 'onnx-community/embeddinggemma-2-ONNX',
        revision: 'daa72c51243991dfcaf9f9137d2c573d8f7790c0',
        chunkerVersion: 11,
        dim: 768,
        deviceId: 'desktop-gemma',
        lastFullReindex: '2026-10-10T00:00:00Z',
        promptVersion: 2,
    };

    it('round-trips promptVersion through writeDeviceMeta / readDeviceMeta', async () => {
        const a = memAdapter();
        await writeDeviceMeta(a, DIR, BASE);
        const read = await readDeviceMeta(a, DIR, 'desktop-gemma');
        expect(read?.promptVersion).toBe(2);
    });

    it('omitted promptVersion in legacy Granite meta reads as undefined and matches promptVersion=1', async () => {
        const a = memAdapter();
        const legacy: SidecarMeta = { ...BASE, modelId: 'ml97', dim: 384 };
        delete legacy.promptVersion;
        await writeDeviceMeta(a, DIR, legacy);
        const read = await readDeviceMeta(a, DIR, 'desktop-gemma');
        expect(read?.promptVersion).toBeUndefined();
        expect(metaAccepts(read, {
            modelId: 'ml97',
            revision: BASE.revision,
            chunkerVersion: 11,
            dim: 384,
            promptVersion: 1,
        })).toBe(true);
    });

    it('rejects a sidecar with a mismatched promptVersion', () => {
        expect(metaAccepts(BASE, {
            modelId: BASE.modelId,
            revision: BASE.revision,
            chunkerVersion: 11,
            dim: 768,
            promptVersion: 2,
        })).toBe(true);
        expect(metaAccepts({ ...BASE, promptVersion: 1 }, {
            modelId: BASE.modelId,
            revision: BASE.revision,
            chunkerVersion: 11,
            dim: 768,
            promptVersion: 2,
        })).toBe(false);
        expect(metaAccepts({ ...BASE, promptVersion: undefined }, {
            modelId: BASE.modelId,
            revision: BASE.revision,
            chunkerVersion: 11,
            dim: 768,
            promptVersion: 2,
        })).toBe(false);
    });
});
