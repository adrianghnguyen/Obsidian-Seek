/**
 * Single source of truth for minor/small catch-up: quiet green-dot chrome,
 * pass-scoped file counts vs vault coverage overlay, and the 2% inventory threshold.
 *
 * Energy saver does not own this threshold. Compact chrome never puts remaining
 * numbers on a sub-2% leftover (no orange 4). When saver *holds* that leftover,
 * the reporter uses muted pause instead of glow — same “no remaining on chip”
 * contract. A *running* tiny leftover stays quiet-icon even if energySaver is on.
 */

/** Pass size below this fraction of indexed files → quiet (green glow) not Updating. */
export const MINOR_CATCHUP_FRACTION = 0.02;

export type CatchUpJobKind = 'full' | 'delta' | 'catchup';

export function isCatchUpEmbedKind(kind: CatchUpJobKind | null | undefined): boolean {
    return kind === 'catchup' || kind === 'delta';
}

/** True when the embed pass is tiny relative to vault inventory (same threshold as quiet UI). */
export function isSmallCatchUpPass(passTotal: number, inventoryFiles: number): boolean {
    const pass = Math.floor(passTotal);
    const inventory = Math.floor(inventoryFiles);
    if (pass <= 0 || inventory <= 0) return false;
    return pass / inventory < MINOR_CATCHUP_FRACTION;
}

/** True when idle coverage is complete or missing less than 2% of total notes. */
export function isCompleteOrMinorCoverageGap(done: number, total: number): boolean {
    const t = Math.floor(total);
    if (!Number.isFinite(t) || t <= 0) return false;
    const d = Math.floor(done);
    const missing = Math.max(0, t - Math.max(0, Number.isFinite(d) ? d : 0));
    return missing === 0 || isSmallCatchUpPass(missing, t);
}

export interface CatchUpPresentationInput {
    goodEnough?: boolean;
    inventoryFiles: number | null;
    job?: { done: number; total: number; kind?: CatchUpJobKind } | null;
    /** Catch-up / flush / reindex embed activity, or an active coordinator job. */
    indexingActive: boolean;
    /** Pending catch-up before a coordinator job starts. */
    catchUpPending?: boolean;
    /** Known pending/missing note count when no coordinator job exists yet. */
    pendingCount?: number | null;
}

export type CatchUpPresentation = 'quiet' | 'moderate';

/**
 * Classify catch-up/delta passes on a good-enough index. Full reindex and
 * non-catch-up jobs return null (callers fall through to indexing chrome).
 */
export function classifyCatchUpPresentation(input: CatchUpPresentationInput): CatchUpPresentation | null {
    const job = input.job;
    const inventory = input.inventoryFiles ?? 0;
    if (input.indexingActive && job && job.total > 0) {
        if (!input.goodEnough) return null;
        if (inventory <= 0) return null;
        if (job.kind === 'full') return null;
        if (job.kind != null && !isCatchUpEmbedKind(job.kind)) return null;
        return isSmallCatchUpPass(job.total, inventory) ? 'quiet' : 'moderate';
    }
    if (input.catchUpPending && (!job || job.total <= 0)) {
        if (!input.goodEnough || inventory <= 0) return null;
        const pending = Math.floor(input.pendingCount ?? 0);
        if (pending > 0 && isSmallCatchUpPass(pending, inventory)) return 'quiet';
    }
    return null;
}

/**
 * Status chrome file counts: catch-up/delta (or tiny pass) use pass done/total,
 * not vault coverage overlay. Full reindex keeps coverage-first display.
 */
/**
 * Inventory remaining can hit 0 while a flush/dirty queue is still running
 * (no coordinator job). Do not paint Indexing 0 — use dirty size or ellipsis.
 */
export function honestIndexingRemaining(input: {
    remaining: number | null;
    mode: string;
    job: { done: number; total: number } | null | undefined;
    dirtyQueueSize?: number;
    flushing?: boolean;
}): number | null {
    const indexing = input.mode === 'indexing'
        || input.mode === 'full-reindex'
        || input.mode === 'catching-up';
    if (!indexing) return input.remaining;
    if (input.remaining != null && input.remaining > 0) return input.remaining;
    const dirty = Math.max(0, Math.floor(input.dirtyQueueSize ?? 0) || 0);
    if (dirty > 0) return dirty;
    const noJob = !input.job || input.job.total <= 0;
    if (input.flushing && noJob) return null;
    return input.remaining;
}

/**
 * Energy saver is holding background catch-up: queued notes exist, but no
 * embed pass is running. Chrome must not look like Catching up / Indexing.
 */
export function isCatchUpHeldByEnergySaver(input: {
    energySaver?: boolean;
    catchUpRunning?: boolean;
    catchUpPending?: boolean;
    dirtyQueueSize?: number;
    jobKind?: CatchUpJobKind | null;
    hydrating?: boolean;
    waitingForSidecar?: boolean;
    dropRecovering?: boolean;
}): boolean {
    if (!input.energySaver) return false;
    if (input.catchUpRunning) return false;
    if (input.hydrating || input.waitingForSidecar || input.dropRecovering) return false;
    if (input.jobKind === 'full') return false;
    const dirty = Math.max(0, Math.floor(input.dirtyQueueSize ?? 0) || 0);
    return !!input.catchUpPending || dirty > 0 || isCatchUpEmbedKind(input.jobKind ?? null);
}

export function shouldPreferPassCountsOverCoverage(input: {
    jobKind?: CatchUpJobKind | null;
    quietCatchUp?: boolean;
    passTotal?: number;
    inventoryFiles?: number | null;
}): boolean {
    if (input.quietCatchUp) return true;
    if (isCatchUpEmbedKind(input.jobKind ?? null)) return true;
    if (input.jobKind === 'full') return false;
    return isSmallCatchUpPass(input.passTotal ?? 0, input.inventoryFiles ?? 0);
}
