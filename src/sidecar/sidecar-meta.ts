// Per-device sidecar metadata + the version gate. A producer device writes its
// meta.<deviceId>.json on every full reindex / compaction; a consumer refuses to
// hydrate from any producer whose format, model, chunker version, or dimension
// differs — because a chunker mismatch means the consumer's local re-chunk won't
// reproduce the producer's ids, so it would silently load nothing and present as
// a relevance regression. Refuse loudly instead. Exception: a documented
// mostly-stable bump (see chunkerSidecarCompatible) may hydrate the id
// intersection and let catch-up re-embed the rest.

import type { DataAdapter } from 'obsidian';
import { metaPathFor, SIDECAR_FORMAT, withDirLock, writeTextAtomic } from './sidecar';
import { pluginIdentity, type IndexIdentity } from '../index/identity';

export interface SidecarMeta {
    format: number; // SIDECAR_FORMAT at write time
    modelId: string; // embedding model id (ml97)
    revision: string | null; // pinned model commit sha (or null = track main) — F10 gate
    chunkerVersion: number; // CHUNKER_VERSION at write time
    dim: number; // embedding dimension (384)
    promptVersion?: number; // prompt-template version (model-registry.ts); omitted = 1
    deviceId: string;
    lastFullReindex: string | null; // ISO timestamp, informational
    // Corpus dense-cosine background (dense-stats.ts), so a hydrate-only device
    // (iOS that never runs a full reindex) inherits the producer's display
    // calibration instead of showing none. Optional + ignored by the version gate
    // (metaAccepts) — a producer that predates these fields just yields no
    // confidence on the consumer until someone full-reindexes.
    bgMean?: number;
    bgStd?: number;
    // Monotone shard-seq allocation floor, owned by sidecar.ts (raiseSeqFloorRaw):
    // raised whenever a max-seq shard is deleted with no higher seq left on disk
    // (crash-orphan reclaim, compact-to-empty, pre-rebuild clearDevice), so a
    // retired embeddings.<dev>.<seq>.bin filename is never republished with
    // different bytes — a peer may still hold the old file, and iCloud offers no
    // cross-file ordering, so a reused name would let fresh jsonl refs resolve
    // against stale bytes (records carry no id binding; the CRC passes). Optional
    // + ignored by metaAccepts. Most meta writers don't know it, so writeDeviceMeta
    // preserves the on-disk value unless the caller sets it explicitly.
    seqFloor?: number;
}

export interface MetaExpectation {
    modelId: string;
    revision: string | null;
    chunkerVersion: number;
    dim: number;
    promptVersion?: number;
}

export async function readDeviceMeta(adapter: DataAdapter, indexDir: string, deviceId: string): Promise<SidecarMeta | null> {
    const path = metaPathFor(indexDir, deviceId);
    try {
        if (!(await adapter.exists(path).catch(() => false))) return null;
        const m = JSON.parse(await adapter.read(path)) as SidecarMeta;
        // Validate the fields hydrate actually depends on: a torn write that drops
        // modelId (the field metaAccepts gates on) or deviceId (which routes the
        // shard/jsonl reads) must refuse the whole device, not reach metaAccepts
        // with a malformed object.
        if (
            typeof m.format !== 'number' ||
            typeof m.chunkerVersion !== 'number' ||
            typeof m.dim !== 'number' ||
            typeof m.modelId !== 'string' ||
            typeof m.deviceId !== 'string'
        )
            return null;
        // revision is the F10 gate field; normalize a missing/legacy value to null
        // (= "track main") so metaAccepts compares cleanly. A format-2 producer
        // always writes it; this only smooths a hand-rolled or future-tolerant meta.
        m.revision = typeof m.revision === 'string' ? m.revision : null;
        // seqFloor is only trusted as a non-negative finite number; a torn or
        // hand-edited value degrades to "no floor recorded", never to NaN math.
        m.seqFloor = typeof m.seqFloor === 'number' && Number.isFinite(m.seqFloor) && m.seqFloor > 0 ? Math.floor(m.seqFloor) : undefined;
        m.promptVersion = typeof m.promptVersion === 'number' && Number.isFinite(m.promptVersion) && m.promptVersion >= 1
            ? Math.floor(m.promptVersion)
            : undefined;
        return m;
    } catch {
        return null;
    }
}

// Runs under the sidecar dir lock: the preserve-read below is a read-modify-write
// against the same meta file the in-lock floor raisers (orphan reclaim, coalesce,
// compact, clearDevice) update, and an unlocked interleaving — read (no floor) →
// fold raises floor and deletes shards → write (no floor) — would erase the floor
// at the exact moment it is the ONLY thing keeping the next flush off a retired
// seq. Callers must NOT already hold the dir lock (withDirLock is not re-entrant);
// the F8 flush path calls this before bulkAppend takes it, which is fine.
export async function writeDeviceMeta(adapter: DataAdapter, indexDir: string, meta: SidecarMeta): Promise<void> {
    return withDirLock(indexDir, async () => {
        let out = meta;
        if (out.seqFloor === undefined) {
            // Preserve a floor this caller doesn't know about — the per-flush F8 meta
            // rewrite (search.ts) constructs a fresh object every pass and would
            // otherwise erase the floor the first flush after a reclaim. RAW read, not
            // readDeviceMeta: the floor must survive even in a meta the version gate
            // rejects (e.g. the stale-format leftover clearDevice keeps).
            try {
                const prior = JSON.parse(await adapter.read(metaPathFor(indexDir, meta.deviceId))) as { seqFloor?: unknown };
                if (typeof prior.seqFloor === 'number' && Number.isFinite(prior.seqFloor) && prior.seqFloor > 0) {
                    out = { ...meta, seqFloor: Math.floor(prior.seqFloor) };
                }
            } catch { /* no prior meta — nothing to preserve */ }
        }
        await writeTextAtomic(adapter, metaPathFor(indexDir, out.deviceId), JSON.stringify(out, null, 2));
    });
}

// Producer chunker versions this consumer can still reproduce enough ids to
// hydrate. Exact match always. Allowlisted older versions are the packChunks
// v11 case: v10 ids stay for notes that do not collapse, so greedy hydrate
// takes the intersection and catch-up re-embeds collapsed small notes. Do not
// treat every N-1 bump as compatible — v8/v9 (and earlier) change ids for
// most notes; accepting them would stamp an empty index as healed.
export function chunkerSidecarCompatible(producer: number, consumer: number): boolean {
    if (producer === consumer) return true;
    if (consumer === 11 && producer === 10) return true;
    return false;
}

// A null/missing meta is a refusal — compatibility can't be proven without it.
export function metaAccepts(meta: SidecarMeta | null, expect: MetaExpectation): boolean {
    if (!meta) return false;
    return (
        meta.format === SIDECAR_FORMAT &&
        meta.modelId === expect.modelId &&
        meta.revision === expect.revision &&
        chunkerSidecarCompatible(meta.chunkerVersion, expect.chunkerVersion) &&
        meta.dim === expect.dim &&
        (meta.promptVersion ?? 1) === (expect.promptVersion ?? 1)
    );
}

// The cross-device slice of the build identity, in the exact shape metaAccepts
// compares. Centralizes the field list so the producer write + every hydrate gate
// stop hand-repeating { modelId, revision, chunkerVersion, dim } — one identity
// source (identity.ts), no drift between call sites. The slice deliberately omits
// analyzerVersion + dbVersion: two devices can differ on those and still exchange
// reproducible chunk_ids + comparable vectors, so the sidecar hydrates across them
// (see identity.ts for the full rationale).
export function expectationFor(id: IndexIdentity = pluginIdentity()): MetaExpectation {
    return {
        modelId: id.modelId,
        revision: id.revision,
        chunkerVersion: id.chunkerVersion,
        dim: id.dim,
        promptVersion: id.promptVersion ?? 1,
    };
}

// Epoch (ms) of a producer's last full reindex. Null / absent / unparseable
// timestamps yield -Infinity so they sort below every real pass — used by
// fleet-role resolution and hydrate's "freshest producer" pick.
export function fullReindexEpoch(m: SidecarMeta | null): number {
    const t = m?.lastFullReindex ? Date.parse(m.lastFullReindex) : NaN;
    return Number.isNaN(t) ? -Infinity : t;
}
