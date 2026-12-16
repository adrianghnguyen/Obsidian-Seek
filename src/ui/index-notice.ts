// The VISIBLE half of the version-identity gate (identity.ts is the invisible half:
// pure "is this index stale?" predicates). This is the pure copy + policy for the
// version-stale warning shown when the local index was built under an older Seek
// version than the running build — used by BOTH the toast (main.ts) and the
// search-modal banner (search-modal.ts), so the copy lives here once and can't drift.
//
// A 'version' mismatch surfaces as ONE of two banners, split by whether a peer's current
// index is actually on its way (the `peerSyncPending` signal) — the two questions a user
// actually asks ("can I search now?" / "do I need to do anything?"):
//   • peer syncing → SYNCING. Another device already holds a current index that hasn't
//                    finished syncing down; this device heals from it embed-free on the
//                    next poll. Calm, no action — an info banner with no button.
//   • no peer      → STALE, action needed. No peer index is coming (e.g. a single-device
//                    or mobile-only vault), so only an explicit reindex recovers it. A
//                    warning banner whose button opens Settings.
// NOTE the split is the peer signal, NOT indexHealth: the local drift-recovery ladder also
// sets indexHealth='recovering', and that case must stay silent (no false "syncing" claim).
//
// A 'peer-ahead' reason is the MIRROR of 'version': here the local index matches the local
// build, but another device's sidecar is at a NEWER chunkerVersion this build can't read.
// The honest fix is "update Seek on this device", not "reindex" — so it's its own warning
// banner (no reindex button; updating the plugin is what heals it). Always 'degraded'.
//
// The other states stay silent:
//   • 'drift'  — drift-recovery exhausted; a different failure with its own settings
//                affordance. "Index change detected … reindex" would mislead.
//   • null     — e.g. the 'drained' heal (unstamped-but-current index, edits deferred):
//                not a real format change, so no banner.
//
// Platform-independent on purpose: the message + tone vary by index STATE, not by device,
// so the modal renders the same thing everywhere (the reindex itself lives behind the
// Settings affordance, which owns any platform-specific guardrails).

import {
    classifyCatchUpPresentation,
    honestIndexingRemaining,
    type CatchUpPresentation,
} from './catch-up-presentation';

export {
    MINOR_CATCHUP_FRACTION,
    classifyCatchUpPresentation,
    isCatchUpHeldByEnergySaver,
    type CatchUpPresentation,
    type CatchUpPresentationInput,
} from './catch-up-presentation';

export type DegradedReason = 'version' | 'drift' | 'peer-ahead' | 'stuck' | null;
export type IndexHealth = 'healthy' | 'recovering' | 'degraded';

export interface IndexBannerSpec {
    message: string;
    // 'info' = reassuring (syncing, no action); 'warn' = action needed (stale). Drives the
    // banner's color and whether the modal shows the "Open settings" button (info hides it).
    tone: 'info' | 'warn';
    showAction: boolean;
}

// One source of truth for the copy (toast + banner). Kept exported so the test asserts
// against the same string the UI shows.
export const INDEX_STALE_MSG = 'Index change detected. Search results may be inaccurate. Please reindex.';
export const INDEX_SYNCING_MSG = 'A newer index is syncing from another device. Results may be inaccurate.';
export const INDEX_WAITING_SIDECAR_MSG = 'Waiting for the shared index files from the producer device. Search will hydrate without re-embedding once they are fully on disk.';
export const INDEX_PEER_AHEAD_MSG = 'Another device has a newer index. Update Seek on this device to use it.';
// Boot watchdog: startup exceeded its expected window without becoming searchable.
// Unlike INDEX_STARTING_MSG (an optimistic "in a moment"), this copy admits the wait
// and points at recovery — the old "Starting" state promised progress that never came.
export const INDEX_STUCK_TITLE = 'Startup is taking too long';
export const INDEX_STUCK_MSG = 'Seek has been starting much longer than expected. Resume indexing in Settings, or rebuild if it stays stuck.';
// Settings recovery affordance shown ONLY while startup is stuck or the store is
// locked. Unlike the command palette (which the user must know to search), this puts
// the recovery action directly next to the state that needs it.
export const INDEX_RECOVERY_NAME = 'Recover search index';
export const INDEX_RECOVERY_STUCK_DESC = 'Startup or an aborted reindex did not finish. Resume indexing to continue missing notes. Rebuild only if resume does not help (this re-embeds every note).';
export const INDEX_RECOVERY_LOCKED_DESC = 'Seek could not open the index database. Retry first; if it stays locked, rebuild the index (this re-embeds every note).';
export const INDEX_RECOVERY_STALL_DESC = 'Indexing stopped making progress. Resume indexing to continue missing notes; rebuild only if resume does not help (this re-embeds every note).';
export const INDEX_STALL_NOTICE = 'Seek: indexing stopped making progress. Open Settings → Seek → Recover search index (Resume indexing first; rebuild if it stays stuck).';
// Shown (rate-limited) when index commits fail with QuotaExceededError — device
// storage is full. The un-committed files stay dirty by the drain's own criterion,
// so once space frees up the normal catch-up path heals them without a manual
// reindex; the copy promises exactly that and nothing more.
export const INDEX_QUOTA_MSG = 'Seek: device storage is full — some notes could not be indexed. Free up space and Seek will catch up automatically.';

// `peerSyncPending` = a peer device's CURRENT-version sidecar is present but hasn't
// finished syncing down (set only at the version-stale branch, from peerSidecarPresent()).
// It is the discriminator for the calm "syncing" banner — NOT health==='recovering'.
// Why a dedicated signal and not the health value: the LOCAL drift-recovery ladder also
// sets indexHealth='recovering' (over a possibly version-stale index), so keying "a peer
// is syncing" off 'recovering' falsely shows "syncing from another device" on a
// single-device vault mid drift-recovery. The peer fact must be carried explicitly.
export function indexBannerSpec(
    health: IndexHealth,
    reason: DegradedReason,
    peerSyncPending = false,
    waitingForSidecar = false,
): IndexBannerSpec | null {
    // Boot watchdog fired: startup never reached a searchable state (the store
    // opened but hydrate stalled, or a backing-store read never resolved). This is
    // the ONLY reason that offers recovery actions, so the user is never stranded
    // on a permanent "Starting" with no path forward.
    if (reason === 'stuck') return { message: INDEX_STUCK_MSG, tone: 'warn', showAction: true };
    // Local build is behind a peer's index version: the fix is to update the plugin (not
    // reindex), so warn with no action button. Independent of health (always 'degraded').
    if (reason === 'peer-ahead') return { message: INDEX_PEER_AHEAD_MSG, tone: 'warn', showAction: false };
    // Producer shards missing, dataless, or still copying — wait, do not catch-up-embed.
    // This is independent of version health: Gemma settings with no matching sidecar
    // on disk is the same wait as a version-stale Mac waiting on Windows files.
    if (waitingForSidecar) {
        return { message: INDEX_WAITING_SIDECAR_MSG, tone: 'info', showAction: false };
    }
    if (reason !== 'version') return null;
    // A peer's current index is on its way (heals embed-free on the next poll): say so,
    // calmly, and offer no button — there is nothing for the user to do. Gated on the
    // explicit peer signal so local drift recovery (recovering, no peer) stays silent.
    if (peerSyncPending) return { message: INDEX_SYNCING_MSG, tone: 'info', showAction: false };
    // Genuinely stale with no incoming heal: warn and hand them the reindex affordance.
    if (health === 'degraded') return { message: INDEX_STALE_MSG, tone: 'warn', showAction: true };
    // recovering + version with no peer = the local drift-recovery ladder running over a
    // version-stale index: silent (the degraded stale banner re-asserts on the next poll).
    return null;
}

export const INDEX_STARTING_TITLE = 'Starting up';
export const INDEX_STARTING_MSG = 'Seek is loading the search index. This is not an empty vault — search will be available in a moment.';
export const INDEX_RESTORING_TITLE = 'Restoring';
export const INDEX_RESTORING_MSG = 'Seek is restoring the search index from another device. Waiting until those files are fully on this disk — it will not re-embed locally.';
export const INDEX_BUILDING_TITLE = 'Indexing';
export const INDEX_BUILDING_MSG = 'Seek is still building the full search index. Results will be available when the pass finishes.';
export const INDEX_NO_INDEX_TITLE = 'No index yet';
export const INDEX_NO_INDEX_MSG = 'This vault has not been indexed. Nothing is loading in the background — build an index in Seek settings to search.';
export const INDEX_NO_INDEX_LABEL = 'None';
export const INDEX_STARTING_LABEL = 'Starting';
export const INDEX_RESTORING_LABEL = 'Restoring';
export const INDEX_MODEL_LOADING_LABEL = 'Loading';
/** Footer (i) while the embedding model is still loading. */
export const INDEX_MODEL_LOADING_HELP = 'Seek is loading the embedding model. Search uses it as soon as it is ready.';
export const INDEX_ERROR_LABEL = 'Error';
export const INDEX_INDEXING_LABEL = 'Indexing';
export const INDEX_UPDATING_LABEL = 'Updating';
/** Footer (i) on Updating — inventory is complete; leftover edits are still embedding. */
export const INDEX_FLUSH_UPDATING_HELP = 'Your notes are already searchable. Seek is still catching up a few recent edits in the background.';
export const INDEX_UP_TO_DATE_LABEL = 'Ready';
export const INDEX_LOCKED_TITLE = 'Index locked';
export const INDEX_LOCKED_MSG = 'Seek cannot open the search index database. Run **Recover search index** in Seek settings (Retry first; rebuild if it stays locked), or quit Obsidian if it stays locked.';
export const INDEX_LOCKED_LABEL = 'Locked';
export const INDEX_STUCK_LABEL = 'Stuck';

export type IndexLoadPhase = 'hydrating' | 'indexing' | 'idle';
export type IndexLoadKind = 'resting' | 'starting' | 'restoring' | 'indexing' | 'onboarding' | 'locked' | 'stuck';
export type IndexFooterKind = 'restoring' | 'starting' | 'error' | 'indexing' | 'updating' | 'model-loading' | 'no-index' | 'up-to-date' | 'locked' | 'stuck';
export type IndexFooterTone = 'info' | 'accent' | 'bad' | 'warn' | 'mid' | 'good';
/** Shared by status bar, settings card, modal, and CLI — one precedence tree. */
export type IndexUiStatus = 'none' | 'starting' | 'restoring' | 'ok' | 'updating' | 'indexing' | 'error' | 'locked' | 'stuck';

export const QUIET_CATCHUP_HINT = 'Re-embedding a few edited notes.';

export type IndexStatusHelpKey =
    | IndexUiStatus
    | 'quiet-catchup'
    | 'catching-up'
    | 'catch-up-paused'
    | 'full-reindex'
    | 'verifying'
    | 'recovering';

export const INDEX_STATUS_HELP: Record<IndexStatusHelpKey, string> = {
    none: 'This vault has no search index yet. Build one in Seek settings to search.',
    starting: 'Seek is loading or scheduling the index. Search opens once the vault is searchable.',
    restoring: 'Seek is restoring the index from shared files on disk — not re-embedding locally.',
    ok: 'Index matches your vault. Edits queue background catch-up automatically.',
    'quiet-catchup': 'Search is up to date. Seek is updating embeddings for a small number of edited notes in the background.',
    updating: 'Seek is catching up on a larger batch of edited notes. Search stays available; the yellow dot means a bigger background pass.',
    'catching-up': 'Seek is embedding queued edits so search stays current. The orange badge shows files left in this pass.',
    'catch-up-paused': 'Energy saver is holding background catch-up. Queued notes wait until you turn energy saver off, search, or bring Obsidian to the foreground.',
    'full-reindex': 'Seek is rebuilding the whole vault index. Progress counts are for this full pass.',
    verifying: 'Seek is walking the vault to verify sidecar index files — no re-embedding unless a mismatch is found.',
    recovering: 'Seek is recovering index files after a failed drop or reset — restoring from disk before search catches up.',
    indexing: 'Seek is rebuilding or indexing a large share of notes. Progress and counts apply.',
    error: 'The index needs attention — check Settings → Seek for recovery options.',
    locked: 'Seek could not open the index database. Use Recover search index in Settings.',
    stuck: 'Startup or indexing took too long. Resume or rebuild from Settings → Seek.',
};

export const ENERGY_SAVER_ON_LABEL = 'Energy saver on';
export const ENERGY_SAVER_HELP =
    'Energy saver is on for this computer: Seek skips GPU work when you hide Obsidian, waits 30 minutes of idle before embedding edits, and unloads the model after a few quiet minutes. Search still loads the model when you query.';

export function resolveIndexStatusHelp(
    health: IndexUiStatus,
    quietCatchUp = false,
): string {
    if (quietCatchUp && health === 'ok') return INDEX_STATUS_HELP['quiet-catchup'];
    return INDEX_STATUS_HELP[health] ?? INDEX_STATUS_HELP.ok;
}

export interface IndexLoadFlags {
    hydrating: boolean;
    catchUpPending: boolean;
    catchUpRunning: boolean;
    flushing: boolean;
    writing: boolean;
    /** Full or incremental reindex task (settings reindex, bulk flush). */
    indexing?: boolean;
}

export interface IndexLoadInput {
    chunks: number | null;
    phase: IndexLoadPhase;
    catchUpPending?: boolean;
    waitingForSidecar?: boolean;
    /** Active coordinator pass — full rebuild blocks search even on a populated store. */
    jobKind?: 'full' | 'delta' | 'catchup' | null;
    /** Canonical status — when ok, populated inventory wins over a stale modal probe. */
    uiHealth?: IndexUiStatus;
    /** Plugin inventory chunks (status bar); may lead the modal store probe on first open. */
    inventoryChunks?: number | null;
}

export interface IndexLoadSpec {
    kind: IndexLoadKind;
    title?: string;
    message?: string;
    showAction: boolean;
}

// Snapshot the search-modal footer reads on each poll. Health/reason/peer are
// the same signals the version-stale banner uses; phase/waitingForSidecar are
// the hydrate/index wait path. `indexLoadSpec.kind` stays 'resting' once any
// chunks exist, so the footer also looks at phase (a populated index can still
// be hydrating or indexing).
export interface IndexLoadState {
    phase: IndexLoadPhase;
    catchUpPending?: boolean;
    waitingForSidecar?: boolean;
    health?: IndexHealth;
    reason?: DegradedReason;
    peerSyncPending?: boolean;
    /** Coordinator pass currently driving the status-bar badge, or null. */
    job?: { done: number; total: number; paused?: boolean; kind?: 'full' | 'delta' | 'catchup' } | null;
    /** Snapshot remaining — footer formats this, does not recompute from job. */
    remaining?: number | null;
    dirtyQueueSize?: number;
    flushing?: boolean;
    /** Canonical UI status — every surface must show this, not a local remapping. */
    uiHealth?: IndexUiStatus;
    /** Status-bar inventory; modal may use when uiHealth is ok and the store probe lags. */
    inventoryChunks?: number | null;
    inventoryFiles?: number | null;
    goodEnough?: boolean;
    statusReport?: IndexFooterInput['statusReport'];
}

export interface IndexFooterInput {
    kind: IndexLoadKind;
    modelReady: boolean;
    phase?: IndexLoadPhase;
    health?: IndexHealth;
    reason?: DegradedReason;
    peerSyncPending?: boolean;
    waitingForSidecar?: boolean;
    job?: { done: number; total: number; paused?: boolean; kind?: 'full' | 'delta' | 'catchup' } | null;
    remaining?: number | null;
    dirtyQueueSize?: number;
    flushing?: boolean;
    uiHealth?: IndexUiStatus;
    /** Authoritative snapshot — footer labels must match status bar + Settings. */
    statusReport?: {
        mode: IndexUiStatus | 'full-reindex' | 'catching-up' | 'catch-up-paused' | 'recovering' | 'verifying';
        compact: string;
        tone: string;
        health: IndexUiStatus;
        label?: string;
        /** Longer hover / aria copy — same producer as status bar tooltips. */
        help?: string;
        /** Same flag as IndexStatusReport.energySaver — footer must not call getEnergySaver. */
        energySaver?: boolean;
        quietCatchUp?: boolean;
        hydrateProgress?: { done: number; total: number; percent?: number } | null;
        progress?: { phase: string; units: { done: number; total: number; percent: number; determinate: boolean } | null };
    };
    /** Same inputs the status bar uses for classifyCatchUpPresentation. */
    goodEnough?: boolean;
    inventoryFiles?: number | null;
}

export interface IndexFooterStatus {
    kind: IndexFooterKind;
    label: string;
    icon: string;
    tone: IndexFooterTone;
    /** When set, footer paints the status-bar numbered badge instead of a lucide icon. */
    badgeCount?: number | null;
    /** Descriptive tooltip — matches status bar / Settings (i) help. */
    help?: string;
    /** Hoverable (i) next to the label — used for Updating plus remaining counts. */
    showInfo?: boolean;
}

// Hydrate holds the write mutex, so `writing` must not win over an explicit hydrating
// flag — otherwise the modal would say "indexing" during an embed-free restore.
// warmCaches is a frame/BM25 rebuild, not note indexing — it must not flip this to
// 'indexing'.
export function resolveIndexLoadPhase(flags: IndexLoadFlags): IndexLoadPhase {
    if (flags.hydrating) return 'hydrating';
    // catchUpPending is queued work, not embeds. Painting it as indexing makes every
    // reload+Search look like "building index" while the modal pauses the drain.
    if (flags.indexing || flags.catchUpRunning || flags.flushing || flags.writing) {
        return 'indexing';
    }
    return 'idle';
}

export interface IndexUiStatusInput {
    /** IndexedDB refused to open after short retries — beats starting/ready. */
    storeLocked?: boolean;
    /** Boot watchdog fired: startup exceeded its expected window without becoming searchable. */
    stuck?: boolean;
    /** Plugin construct → onload sidecar/reconcile IIFE (and optional startup cache warm). */
    booting: boolean;
    /** First post-boot scheduling decision (idle vs catch-up vs full) not yet applied. */
    bootDecisionPending?: boolean;
    /** Actual sidecar hydrate in flight (startup, periodic, identity, drift). */
    hydrating: boolean;
    /** Greedy hydrate: three-day tier done — search gate released; older recovery may continue. */
    goodEnough?: boolean;
    waitingForSidecar: boolean;
    peerSyncPending: boolean;
    health: IndexHealth;
    reason: DegradedReason;
    /** Real note-embed activity: catch-up, flush, full reindex — not cache warm. */
    indexing: boolean;
    /** Queued catch-up. Not indexing until embeds run. Empty+pending → starting, not none. */
    catchUpPending?: boolean;
    job?: { done: number; total: number; kind?: 'full' | 'delta' | 'catchup' } | null;
    searchableChunks: number | null;
    inventoryFiles: number | null;
    /**
     * Wipe started (noteIndexDropped / failed clearAllStores) and restore has
     * not finished — empty inventory must not paint None/error.
     */
    dropRecovering?: boolean;
    /**
     * Fleet inspect: false = hydrate-only Consumer. Boot on that device is
     * sidecar restore, not a local first-index "Starting up".
     */
    mayFullReindex?: boolean | null;
}

/**
 * Canonical UI status. Precedence (last-write-wins with explicit rank):
 * locked > stuck > consumer/peer restore > hydrate (empty-after-drop or in-flight)
 * > startup > catch-up/indexing job > drop-recovering > integrity error > empty > ready.
 * Cache warming is invisible here (search stays usable on a populated index).
 *
 * Greedy background hydrate on an already-searchable store may show Indexing.
 * A drop (0/0 inventory) or consumer wait must not flash None or Indexing.
 */
export function resolveIndexUiStatus(input: IndexUiStatusInput): IndexUiStatus {
    if (input.storeLocked) return 'locked';
    // Boot watchdog fired: the boot continuation never became searchable within the
    // expected window. Stuck outranks starting/restoring so every surface (status bar,
    // Settings, modal footer, CLI) shows action-required instead of perpetual progress.
    if (input.stuck) return 'stuck';
    if (input.waitingForSidecar || input.peerSyncPending) {
        return 'restoring';
    }
    const chunks = input.searchableChunks;
    const files = input.inventoryFiles ?? 0;
    const emptyInventory = (chunks ?? 0) === 0 && files === 0;
    if (input.hydrating) {
        // Drop+hydrate, boot hydrate, and empty restore beat catch-up chrome.
        // Booting must not hide an in-flight sidecar walk behind Starting up.
        // Only a populated good-enough store (greedy background hydrate) stays Indexing.
        if (input.goodEnough && !emptyInventory && chunks != null) return 'indexing';
        return 'restoring';
    }
    // Consumer (and unknown-not-lead) boot is fleet restore even before the
    // hydrate flag latches — never a static Starting up with no counts.
    if (input.booting && input.mayFullReindex === false) return 'restoring';
    if (input.booting) return 'starting';
    const jobActive = input.indexing || (input.job != null && input.job.total > 0);
    if (input.dropRecovering && !jobActive) return 'restoring';
    if (input.health === 'degraded' || input.reason === 'peer-ahead') return 'error';
    if (jobActive) {
        const catchUp = classifyCatchUpPresentation({
            goodEnough: input.goodEnough,
            inventoryFiles: input.inventoryFiles,
            job: input.job,
            indexingActive: true,
        });
        if (catchUp === 'quiet') return 'ok';
        if (catchUp === 'moderate') return 'updating';
        return 'indexing';
    }
    if (input.bootDecisionPending || chunks == null) return 'starting';
    if (emptyInventory) {
        // Queued first build — not "no index", not "still indexing your notes".
        if (input.catchUpPending) return 'starting';
        return 'none';
    }
    return 'ok';
}

export interface SidecarHydrateWaitResult {
    hydrated: number;
    skippedPartialNotes?: number;
    acceptedProducers?: number;
    waitingForProducer?: boolean;
    incompleteFolder?: boolean;
    datalessShards?: number;
}

/** Warm no-op hydrate (accepted producer, nothing new) must clear Restoring. */
export function resolveSidecarWait(
    result: SidecarHydrateWaitResult,
    inventoryChunks: number | null,
): boolean {
    if (result.waitingForProducer || result.incompleteFolder || (result.datalessShards ?? 0) > 0) return true;
    if (result.hydrated > 0) return false;
    return (result.skippedPartialNotes ?? 0) > 0 && (inventoryChunks ?? 0) === 0;
}

/**
 * True when hydrate/rebuild finished a restore (including warm no-op).
 * Incomplete producer files and consumer wait must not count as healed.
 */
export function sidecarHydrateHealedIndex(result: SidecarHydrateWaitResult | null | undefined): boolean {
    if (!result) return false;
    if (result.waitingForProducer || result.incompleteFolder || (result.datalessShards ?? 0) > 0) {
        return false;
    }
    return result.hydrated > 0 || (result.acceptedProducers ?? 0) > 0;
}

/** CLI / headless search gate — null when the index checklist is satisfied. */
export type CliSearchGateHealth = 'ok' | 'updating' | 'starting' | 'restoring' | 'indexing' | 'error' | 'none' | 'locked' | 'stuck';

export interface CliSearchGateInput {
    warmPhase: 'starting' | 'restoring' | null;
    uiHealth: CliSearchGateHealth;
    chunks: number | null;
    /** Full first-index or reindex pass — block even when chunks > 0. */
    fullJobActive?: boolean;
    /**
     * True while boot / startup cache warm is still populating the resident
     * frame and BM25 index (e.g. post-markIndexGoodEnough, pre-bootComplete).
     */
    frameWarmPending?: boolean;
}

export const CLI_SEARCH_GATE_STARTING = 'Seek not ready — search index still loading';
export const CLI_SEARCH_GATE_RESTORING = 'Seek not ready — restoring search index from another device';
export const CLI_SEARCH_GATE_INDEXING = 'Seek not ready — index still building';
export const CLI_SEARCH_GATE_NO_INDEX = 'Seek not ready — no indexed notes yet';
export const CLI_SEARCH_GATE_LOCKED = 'Seek not ready — search index is locked';
export const CLI_SEARCH_GATE_STUCK = 'Seek not ready — startup is taking longer than expected (retry or rebuild the index)';
/** Soft (non-blocking) notice for a populated store still warming at boot. */
export const CLI_SEARCH_WARMING = 'Seek is warming up — lexical results only until semantic search is ready';

export function resolveCliSearchGate(input: CliSearchGateInput): string | null {
    if (input.uiHealth === 'locked') return CLI_SEARCH_GATE_LOCKED;
    // Stuck with a populated store: search still serves the last good index. Only
    // an empty/unknown store is a hard CLI refusal (retry or rebuild).
    if (input.uiHealth === 'stuck') {
        if (input.chunks != null && input.chunks > 0) return null;
        return CLI_SEARCH_GATE_STUCK;
    }
    // A full rebuild is always a hard block — even over a populated store and
    // even while booting. Results mid-pass are partial and misleading.
    if (input.fullJobActive) return CLI_SEARCH_GATE_INDEXING;
    // Starting/restoring on a POPULATED store is a soft state, not a refusal:
    // ensureFrame serves the warm/stale frame behind the writer mutex and
    // searchLexicalOnly needs no embedder, so lexical results are safe and
    // useful while caches hydrate. The handler marks the response ready:false.
    // An empty store still hard-blocks — there is genuinely nothing to serve.
    const populated = input.chunks != null && input.chunks > 0;
    if (populated) {
        if (input.warmPhase === 'starting' || input.uiHealth === 'starting') return CLI_SEARCH_WARMING;
        if (input.warmPhase === 'restoring' || input.uiHealth === 'restoring') return CLI_SEARCH_WARMING;
        if (input.frameWarmPending) return CLI_SEARCH_WARMING;
        if (input.uiHealth === 'updating' || input.uiHealth === 'ok') return null;
    }
    if (populated) return null;
    // Starting/restoring with nothing to serve keeps the old refusal copy.
    if (input.warmPhase === 'starting' || input.uiHealth === 'starting') return CLI_SEARCH_GATE_STARTING;
    if (input.warmPhase === 'restoring' || input.uiHealth === 'restoring') return CLI_SEARCH_GATE_RESTORING;
    if (input.uiHealth === 'indexing') return CLI_SEARCH_GATE_INDEXING;
    if (input.chunks == null) return CLI_SEARCH_GATE_STARTING;
    return CLI_SEARCH_GATE_NO_INDEX;
}

/** Drop a 0/0 snapshot that would clobber a known-positive inventory (transient IDB reads). */
export function retainIndexInventory(
    prev: { files: number | null; chunks: number | null },
    next: { files: number; chunks: number },
    force = false,
): { files: number; chunks: number } {
    if (!force && next.files === 0 && next.chunks === 0 && ((prev.chunks ?? 0) > 0 || (prev.files ?? 0) > 0)) {
        return { files: prev.files ?? 0, chunks: prev.chunks ?? 0 };
    }
    return next;
}

/** When Ready and inventory is populated, do not treat a stale zero modal probe as empty. */
export function effectiveModalChunks(
    probe: number | null,
    uiHealth: IndexUiStatus | undefined,
    inventoryChunks: number | null | undefined,
): number | null {
    if (uiHealth === 'ok' && (probe ?? 0) === 0 && (inventoryChunks ?? 0) > 0) {
        return inventoryChunks!;
    }
    return probe;
}

export function indexLoadSpec(input: IndexLoadInput): IndexLoadSpec {
    if (input.uiHealth === 'locked') {
        return { kind: 'locked', title: INDEX_LOCKED_TITLE, message: INDEX_LOCKED_MSG, showAction: false };
    }
    // Boot watchdog fired: check BEFORE the populated-index shortcut below, so a
    // partial index that never became searchable still shows the stuck state and
    // its recovery actions instead of a reassuring "resting" body.
    if (input.uiHealth === 'stuck') {
        return { kind: 'stuck', title: INDEX_STUCK_TITLE, message: INDEX_STUCK_MSG, showAction: true };
    }
    const chunks = effectiveModalChunks(input.chunks, input.uiHealth, input.inventoryChunks);
    // Full rebuild is not searchable until the pass finishes — even when the store
    // still holds chunks from the pre-nuke index or a partial write.
    if (input.jobKind === 'full' && input.phase === 'indexing') {
        return { kind: 'indexing', title: INDEX_BUILDING_TITLE, message: INDEX_BUILDING_MSG, showAction: false };
    }
    // A populated index keeps the resting body (recents) even mid-restore/rebuild.
    // The footer still names the live phase.
    if (chunks != null && chunks > 0) return { kind: 'resting', showAction: false };
    // Empty or not-yet-probed: name the real wait phase. Never claim "no index"
    // while Seek is still starting, restoring, or indexing.
    if (input.waitingForSidecar) {
        return { kind: 'restoring', title: INDEX_RESTORING_TITLE, message: INDEX_RESTORING_MSG, showAction: false };
    }
    if (input.phase === 'hydrating') {
        return { kind: 'starting', title: INDEX_STARTING_TITLE, message: INDEX_STARTING_MSG, showAction: false };
    }
    // Unknown probe: never claim "still indexing" just because catch-up is queued.
    if (chunks == null) {
        if (input.catchUpPending || input.phase === 'indexing') {
            return { kind: 'starting', title: INDEX_STARTING_TITLE, message: INDEX_STARTING_MSG, showAction: false };
        }
        return { kind: 'resting', showAction: false };
    }
    if (input.phase === 'indexing') {
        return { kind: 'indexing', title: INDEX_BUILDING_TITLE, message: INDEX_BUILDING_MSG, showAction: false };
    }
    if (input.catchUpPending) {
        return { kind: 'starting', title: INDEX_STARTING_TITLE, message: INDEX_STARTING_MSG, showAction: false };
    }
    return { kind: 'onboarding', title: INDEX_NO_INDEX_TITLE, message: INDEX_NO_INDEX_MSG, showAction: true };
}

export function isIndexWaitKind(kind: IndexLoadKind): boolean {
    return kind === 'starting' || kind === 'restoring' || kind === 'indexing' || kind === 'locked' || kind === 'stuck';
}

// Search-modal footer: always-visible icon + one-word label. UI path is
// Starting / Restoring / Indexing (plus Loading, None, Error, Ready).
// Peer-sync and sidecar wait both read as Restoring.
function footerRawRemaining(input: IndexFooterInput): number | null {
    return input.remaining ?? (input.job && input.job.total > 0
        ? Math.max(0, input.job.total - input.job.done)
        : null);
}

function footerIndexingRemaining(input: IndexFooterInput, mode: string): number | null {
    return honestIndexingRemaining({
        remaining: footerRawRemaining(input),
        mode,
        job: input.job ?? null,
        dirtyQueueSize: input.dirtyQueueSize,
        flushing: input.flushing,
    });
}

function isInventoryCompleteFlush(input: IndexFooterInput): boolean {
    const raw = footerRawRemaining(input);
    return raw === 0 || (raw == null && (!!input.flushing || (input.dirtyQueueSize ?? 0) > 0));
}

function defaultFooterHelp(spec: IndexFooterStatus, input: IndexFooterInput): string | undefined {
    if (spec.help) return spec.help;
    if (spec.kind === 'updating') return INDEX_FLUSH_UPDATING_HELP;
    if (spec.kind === 'restoring') return INDEX_STATUS_HELP.restoring;
    if (spec.kind === 'starting') return INDEX_STATUS_HELP.starting;
    if (spec.kind === 'stuck') return INDEX_STATUS_HELP.stuck;
    if (spec.kind === 'locked') return INDEX_STATUS_HELP.locked;
    if (spec.kind === 'error') {
        if (input.reason === 'peer-ahead') return INDEX_PEER_AHEAD_MSG;
        if (input.reason === 'version') return INDEX_STALE_MSG;
        return INDEX_STATUS_HELP.error;
    }
    if (spec.kind === 'indexing') return INDEX_STATUS_HELP.indexing;
    if (spec.kind === 'model-loading') return INDEX_MODEL_LOADING_HELP;
    if (spec.kind === 'no-index') return INDEX_STATUS_HELP.none;
    if (spec.kind === 'up-to-date') return INDEX_STATUS_HELP.ok;
    return undefined;
}

/** Extra copy belongs on the hoverable (i), never in a search-modal banner. */
function withFooterInfo(spec: IndexFooterStatus, input: IndexFooterInput): IndexFooterStatus {
    const help = defaultFooterHelp(spec, input);
    if (!help) return spec;
    return { ...spec, help, showInfo: true };
}

export function indexFooterStatus(input: IndexFooterInput): IndexFooterStatus {
    return withFooterInfo(indexFooterStatusCore(input), input);
}

function footerCatchUpPresentation(input: IndexFooterInput): CatchUpPresentation | null {
    if (input.statusReport?.quietCatchUp) return 'quiet';
    const job = input.job;
    const indexingActive = input.phase === 'indexing'
        || input.kind === 'indexing'
        || input.uiHealth === 'indexing'
        || input.uiHealth === 'updating'
        || (job != null && job.total > 0);
    return classifyCatchUpPresentation({
        goodEnough: input.goodEnough
            ?? (input.statusReport?.health === 'ok' || input.uiHealth === 'ok'),
        inventoryFiles: input.inventoryFiles ?? null,
        job,
        indexingActive,
    });
}

function quietFooterReady(input: IndexFooterInput): IndexFooterStatus {
    return {
        kind: 'up-to-date',
        label: INDEX_UP_TO_DATE_LABEL,
        icon: 'check',
        tone: 'good',
        help: input.statusReport?.help,
    };
}

function applyFooterCatchUp(input: IndexFooterInput): IndexFooterStatus | null {
    const catchUp = footerCatchUpPresentation(input);
    if (catchUp === 'quiet') return quietFooterReady(input);
    if (catchUp === 'moderate') {
        const remaining = footerIndexingRemaining(input, 'updating');
        return {
            kind: 'updating',
            label: INDEX_UPDATING_LABEL,
            icon: 'rotate-cw',
            tone: 'warn',
            help: INDEX_FLUSH_UPDATING_HELP,
            showInfo: true,
            badgeCount: remaining != null && remaining > 0 ? remaining : undefined,
        };
    }
    return null;
}

function indexFooterStatusCore(input: IndexFooterInput): IndexFooterStatus {
    const report = input.statusReport;
    if (report) {
        const footHelp = report.help;
        if (report.mode === 'locked' || report.health === 'locked') {
            return { kind: 'locked', label: report.compact, icon: 'lock', tone: 'bad', help: footHelp };
        }
        if (report.mode === 'stuck' || report.health === 'stuck') {
            return { kind: 'stuck', label: report.compact, icon: 'alert-triangle', tone: 'bad', help: footHelp };
        }
        if (report.mode === 'verifying') {
            return { kind: 'starting', label: report.compact, icon: 'rotate-cw', tone: 'info', help: footHelp };
        }
        if (report.mode === 'recovering') {
            return { kind: 'restoring', label: report.compact, icon: 'rotate-cw', tone: report.tone as IndexFooterTone, help: footHelp };
        }
        if (report.mode === 'restoring' || report.health === 'restoring') {
            return { kind: 'restoring', label: report.compact, icon: 'rotate-cw', tone: report.tone as IndexFooterTone, help: footHelp };
        }
        if (report.mode === 'starting' || report.health === 'starting') {
            return { kind: 'starting', label: report.compact, icon: 'rotate-cw', tone: report.tone as IndexFooterTone, help: footHelp };
        }
        if (report.mode === 'error' || report.health === 'error') {
            return { kind: 'error', label: report.compact, icon: 'alert-triangle', tone: 'bad', help: footHelp };
        }
        if (report.mode === 'catch-up-paused') {
            return {
                kind: 'up-to-date',
                label: report.compact,
                icon: 'pause',
                tone: 'mid',
                help: footHelp,
                showInfo: true,
            };
        }
        const catchUpChrome = applyFooterCatchUp(input);
        if (catchUpChrome) return catchUpChrome;
        if (report.mode === 'updating' || report.health === 'updating') {
            return {
                kind: 'updating',
                label: INDEX_UPDATING_LABEL,
                icon: 'rotate-cw',
                tone: 'warn',
                help: INDEX_FLUSH_UPDATING_HELP,
                showInfo: true,
            };
        }
        if (report.mode === 'catching-up') {
            return { kind: 'indexing', label: report.compact, icon: '', tone: 'accent', help: footHelp };
        }
        if (report.mode === 'full-reindex' || report.mode === 'indexing' || report.health === 'indexing') {
            const remaining = footerIndexingRemaining(input, report.mode);
            if (isInventoryCompleteFlush(input)) {
                return {
                    kind: 'updating',
                    label: INDEX_UPDATING_LABEL,
                    icon: 'rotate-cw',
                    tone: 'warn',
                    help: INDEX_FLUSH_UPDATING_HELP,
                    showInfo: true,
                };
            }
            return {
                kind: 'indexing',
                label: report.compact,
                icon: '',
                tone: 'accent',
                badgeCount: remaining,
                help: footHelp,
            };
        }
        if (!input.modelReady) {
            return { kind: 'model-loading', label: INDEX_MODEL_LOADING_LABEL, icon: 'rotate-cw', tone: 'warn' };
        }
        if (report.mode === 'none' || report.health === 'none') {
            return { kind: 'no-index', label: report.compact, icon: 'circle-off', tone: 'mid', help: footHelp };
        }
        return { kind: 'up-to-date', label: report.compact, icon: 'check', tone: 'good', help: footHelp };
    }
    if (input.uiHealth === 'locked') {
        return { kind: 'locked', label: INDEX_LOCKED_LABEL, icon: 'lock', tone: 'bad', help: INDEX_STATUS_HELP.locked };
    }
    if (input.uiHealth === 'stuck' || input.reason === 'stuck') {
        return { kind: 'stuck', label: INDEX_STUCK_LABEL, icon: 'alert-triangle', tone: 'bad', help: INDEX_STATUS_HELP.stuck };
    }
    if (input.uiHealth === 'restoring' || input.kind === 'restoring' || input.waitingForSidecar || input.peerSyncPending) {
        return { kind: 'restoring', label: INDEX_RESTORING_LABEL, icon: 'rotate-cw', tone: 'info' };
    }
    if (input.phase === 'hydrating') {
        return { kind: 'restoring', label: INDEX_RESTORING_LABEL, icon: 'rotate-cw', tone: 'info' };
    }
    if (input.uiHealth === 'starting' || input.kind === 'starting') {
        return { kind: 'starting', label: INDEX_STARTING_LABEL, icon: 'rotate-cw', tone: 'info' };
    }
    if (input.uiHealth === 'error' || input.health === 'degraded' || input.reason === 'peer-ahead') {
        return { kind: 'error', label: INDEX_ERROR_LABEL, icon: 'alert-triangle', tone: 'bad' };
    }
    if (input.health === 'recovering') {
        return { kind: 'starting', label: INDEX_STARTING_LABEL, icon: 'rotate-cw', tone: 'info' };
    }
    const catchUpChrome = applyFooterCatchUp(input);
    if (catchUpChrome) return catchUpChrome;
    if (input.uiHealth === 'updating') {
        return {
            kind: 'updating',
            label: INDEX_UPDATING_LABEL,
            icon: 'rotate-cw',
            tone: 'warn',
            help: INDEX_FLUSH_UPDATING_HELP,
            showInfo: true,
        };
    }
    if (input.uiHealth === 'indexing'
        || (input.uiHealth !== 'ok' && (
            input.kind === 'indexing'
            || input.phase === 'indexing'
            || (input.job != null && input.job.total > 0)
        ))) {
        const remaining = footerIndexingRemaining(input, 'indexing');
        if (isInventoryCompleteFlush(input)) {
            return {
                kind: 'updating',
                label: INDEX_UPDATING_LABEL,
                icon: 'rotate-cw',
                tone: 'warn',
                help: INDEX_FLUSH_UPDATING_HELP,
                showInfo: true,
            };
        }
        return {
            kind: 'indexing',
            label: INDEX_INDEXING_LABEL,
            icon: '',
            tone: 'accent',
            badgeCount: remaining,
        };
    }
    if (!input.modelReady) {
        return { kind: 'model-loading', label: INDEX_MODEL_LOADING_LABEL, icon: 'rotate-cw', tone: 'warn' };
    }
    if (input.kind === 'onboarding') {
        return { kind: 'no-index', label: INDEX_NO_INDEX_LABEL, icon: 'circle-off', tone: 'mid' };
    }
    return { kind: 'up-to-date', label: INDEX_UP_TO_DATE_LABEL, icon: 'check', tone: 'good' };
}
