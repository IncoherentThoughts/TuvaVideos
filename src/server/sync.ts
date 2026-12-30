// `POST /api/sync` (docs/sharing-spec.md §5.2, §6.2–§6.4; tickets #130, #139): the browser hands over its access token
// in the body; the companion calls `video_whoami()` with it through PostgREST, writes the Session record from the
// answer, applies the schema gate, then pulls `shared_changes_since(watermark − 5 min)` and applies it with
// `applyShared` in one SQLite transaction (the tombstones and the ids-only reconcile of `archive_ids` ride in the same
// batch). Only a fully applied pull moves the watermark and `last_sync_at`. The repair cases of §6.4 (first Sync of an
// account, a Shared schema change, a watermark older than tombstone retention, Settings' "Refresh all Shared data")
// pull everything instead, after wiping the Shared rows in the same transaction. The poster download (#140, §6.5) is
// the job's second half: after the apply, with the same token, until the job ends or the token's `exp`.
//
// The token lives in this job's local variables only: never stored, never logged, gone when the job ends. One Sync at
// a time per companion; requests arriving during one are coalesced into a single follow-up run.
import { changesSince, postgrestClient, TIMEOUT_CODE, TIMEOUT_LINE, tokenExp, whoami, type ArchiveCall, type ArchiveEndpoint, type RpcClient } from "../shared/archive";
import { WATERMARK_OVERLAP_MS, type VideoWhoami } from "../shared/archiveWire";
import { schemaGateLine, type SessionRecord, type SyncResponse } from "../shared/session";
import type { ApplySharedResult, Iso, SharedChanges } from "../shared/sharedRows";
import type { Db } from "./db";
import { applyShared, tsMicros } from "./localCopy/apply";
import { runArchiveFollowUps } from "./localCopy/followUps";
import { repointElevated } from "./localCopy/elevated";
import {
  ARCHIVE_SCHEMA_KEY, getMeta, RECONCILE_PENDING_KEY, RECONCILE_PENDING_LINE, readSessionRecord, sessionEpoch, SHARED_SCHEMA, setMeta, updateSessionRecord, writeSessionRecord,
} from "./localCopy/meta";
import { log } from "./log";
import { downloadPosters, type PosterDownloadResult } from "./posters";
import { dropNoopShelved, reconcileBatch, renameThumbnails } from "./reconcile";
import { freeCollidingIds, type FreedIds } from "./localCopy/rekey";

/**
 * One run at a time; calls arriving during a run share one follow-up run, made with the newest argument (the newest
 * token), or with `merge(queued, incoming)` when given (a queued full refetch stays full). Pure apart from `run`.
 */
export function coalesce<A, R>(run: (a: A) => Promise<R>, merge?: (queued: A, incoming: A) => A) {
  let current: Promise<R> | null = null;
  let next: { arg: A; promise: Promise<R> } | null = null;
  const start = (a: A): Promise<R> => {
    const p = run(a).finally(() => {
      if (current === p) current = null;
    });
    current = p;
    return p;
  };
  return {
    request(a: A): Promise<R> {
      if (next) {
        next.arg = merge ? merge(next.arg, a) : a;
        return next.promise;
      }
      if (!current) return start(a);
      const slot = { arg: a, promise: null as unknown as Promise<R> };
      const after = current.then(() => {}, () => {});
      slot.promise = after.then(() => {
        next = null;
        return start(slot.arg);
      });
      next = slot;
      return slot.promise;
    },
    busy: () => current != null || next != null,
  };
}

const fail = (db: Db, o: Partial<SyncResponse> & { error: string }): SyncResponse => ({
  record: readSessionRecord(db), ok: false, reachable: false, unauthorized: false, schema: { client: SHARED_SCHEMA, archive: null }, mustChangePassword: false, pulled: false, ...o,
});

/** The schema gate's line (§6.4), or null when the archive and this checkout agree. */
export const schemaGateError = schemaGateLine;

// ---------------------------------------------------------------------------------------------------------------
// Watermark math and the repair cases (pure)
// ---------------------------------------------------------------------------------------------------------------

/** `shared_tombstone` retention (§6.3): a watermark older than this may have missed a purged tombstone. */
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** `meta` key: the Shared schema the last successful pull was applied under (a change forces a full refetch). */
export const SYNCED_SCHEMA_KEY = "synced_shared_schema";

/**
 * The next pull's `p_since`: the watermark minus the 5-minute `now()` overlap (§6.2), or null (everything) when there
 * is no readable watermark. Rows the overlap pulls again are skipped by the `updated_at` guard.
 */
export function pullSince(watermark: string | null | undefined): Iso | null {
  const us = tsMicros(watermark);
  if (us == null) return null;
  return new Date(Math.floor(us / 1000) - WATERMARK_OVERLAP_MS).toISOString();
}

/** The later of two watermarks (either may be null or unreadable). */
export function laterOf(a: string | null | undefined, b: string | null | undefined): string | null {
  const x = tsMicros(a);
  const y = tsMicros(b);
  if (y == null) return x == null ? null : a!;
  if (x == null) return b!;
  return y > x ? b! : a!;
}

/**
 * The watermark kept after a pull: never later than the archive's own clock at the pull (SYNC-13). One row stamped in
 * the future (a client's clock, an import) would otherwise push `p_since` past every real change until real time
 * caught up, and `laterOf` never lets it come back.
 */
export function clampWatermark(watermark: string | null, serverTime: string | null | undefined): string | null {
  const w = tsMicros(watermark);
  const s = tsMicros(serverTime);
  if (w == null || s == null || w <= s) return watermark;
  return serverTime!;
}

/** `meta` key: the archive's `server_time` at the last successful pull (SYNC-10: what retention is measured from). */
export const LAST_PULL_KEY = "last_pull_server_time";

export type FullReason ="requested" | "first" | "schema" | "retention";

/** Which of §6.4's repair cases applies, or null for an incremental pull. */
export function fullRefetchReason(o: {
  requested: boolean;
  watermark: string | null;
  /** `SYNCED_SCHEMA_KEY`, null when no pull was ever applied. */
  syncedSchema: number | null;
  client: number;
  /** The archive's clock (whoami's `server_time`), ms. */
  serverNowMs: number;
  /**
   * The archive's clock at the last successful pull (`LAST_PULL_KEY`), ms. Tombstones purged since then are the only
   * ones a pull can miss (SYNC-10): a quiet archive leaves the watermark old while every Sync still pulls. Unknown
   * (a Local copy from before this key): the watermark stands in, as before.
   */
  lastPullMs?: number | null;
}): FullReason | null {
  if (o.requested) return "requested";
  const us = tsMicros(o.watermark);
  if (us == null) return "first";
  if (o.syncedSchema !== o.client) return "schema";
  const since = o.lastPullMs != null && Number.isFinite(o.lastPullMs) ? o.lastPullMs : us / 1000;
  if (o.serverNowMs - since > TOMBSTONE_RETENTION_MS) return "retention";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The wipe of a full refetch
// ---------------------------------------------------------------------------------------------------------------

/** Shared tables a full refetch empties: the archive rows (children first), the Proposed rows and the Shared logs. */
export const WIPED_TABLES = [
  "archive_track_artist", "archive_album_credit", "archive_track", "archive_performance", "archive_version", "archive_song", "archive_artist", "archive_album",
  "video_proposed_versions", "video_proposed_songs", "video_proposed_artists", "video_exposed_songs", "video_edit_history", "shared_tombstone",
] as const;
/** The guard's floor: a held Shared Video stamped with it loses to any pulled row. */
const EPOCH = "1970-01-01T00:00:00.000Z";

/**
 * Empties the Shared rows a full pull brings back whole. Shared Videos are not deleted (their Copies, Favorites,
 * resume points and Chapter Favorites hang off them by cascade); their `updated_at` drops to the epoch instead, so the
 * pull overwrites each one and replaces its children wholesale. Run inside the apply's transaction.
 */
export function wipeShared(db: Db): number {
  repointElevated(db); // the wipe takes the stored tombstones: what they still owe this machine's pointers goes first
  let n = 0;
  for (const t of WIPED_TABLES) n += db.query(`DELETE FROM ${t}`).run().changes;
  db.query(`UPDATE videos SET updated_at = ? WHERE id IN (SELECT video_id FROM video_local WHERE shared = 1)`).run(EPOCH);
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------------------------

export interface SyncArgs {
  accessToken: string;
  /** Settings' "Refresh all Shared data". */
  full?: boolean;
}

export interface SyncOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The yt-dlp info cache the Artist matcher reads after archive rows changed (`Config.ytCacheDir`). */
  cacheDir?: string;
  /** Where a failed follow-up is reported (they never fail the Sync). */
  warn?: (line: string) => void;
  /** `Config.thumbsDir`: where downloaded posters go (§6.5). Without it Sync downloads no poster. */
  thumbsDir?: string;
}

const refusal = (r: Extract<ArchiveCall<unknown>, { ok: false }>, what: string) => `The archive refused ${what} (${r.error.code ?? r.error.word})`;

/** SYNC-7: the Sync's line when the record was cleared (or replaced) while it ran. */
export const SIGNED_OUT_DURING_SYNC = "Signed out during the Sync; nothing was applied";
class Interrupted extends Error {}

function recordFromWhoami(db: Db, w: VideoWhoami, nowMs: number): SessionRecord {
  return writeSessionRecord(db, {
    userId: w.user_id,
    email: w.email ?? null,
    displayName: w.display_name ?? null,
    avatarUrl: w.avatar_url ?? null,
    grantLevel: w.grant_level === "editor" || w.grant_level === "member" ? w.grant_level : null,
    archiveRole: w.archive_role ?? null,
    lastVerifiedAt: w.server_time ?? new Date(nowMs).toISOString(),
  });
}

const isWhoami = (w: unknown): w is VideoWhoami =>
  !!w && typeof w === "object" && typeof (w as VideoWhoami).user_id === "string" && typeof (w as VideoWhoami).shared_schema === "number";

/** Local copy tables of the archive's own rows: a pull that touched them runs the matchers' follow-ups. */
const touchedArchive = (a: ApplySharedResult) => a.removed > 0 || Object.entries(a.applied).some(([t, n]) => n > 0 && t.startsWith("archive_"));

export function createSync(db: Db, endpoint: ArchiveEndpoint, opts: SyncOptions = {}) {
  const now = opts.now ?? Date.now;
  const warn = opts.warn ?? ((l: string) => console.warn(l));
  const once = async ({ accessToken, full = false }: SyncArgs): Promise<SyncResponse> => {
    const exp = tokenExp(accessToken);
    if (exp != null && exp * 1000 <= now()) return fail(db, { error: "The session's access token has expired", unauthorized: true, full });
    // SYNC-3: the sign-in confirmation is open; a Sync now would reconcile before Continue.
    if (getMeta(db, RECONCILE_PENDING_KEY)) return fail(db, { reachable: true, error: RECONCILE_PENDING_LINE, full });
    // SYNC-7: a Sign out while this job awaits the archive bumps the epoch; the job then writes nothing.
    const epoch = sessionEpoch(db);
    const interrupted = () => (sessionEpoch(db) !== epoch ? SIGNED_OUT_DURING_SYNC : getMeta(db, RECONCILE_PENDING_KEY) ? RECONCILE_PENDING_LINE : null);
    const c: RpcClient = postgrestClient(endpoint, accessToken, opts.fetchImpl);
    const r = await whoami(c);
    if (!r.ok) {
      if (r.unreachable) return fail(db, { error: "The archive can't be reached", full });
      return fail(db, { reachable: true, unauthorized: r.unauthorized || r.error.word === "forbidden", error: refusal(r, "the Sync"), full });
    }
    if (!isWhoami(r.value)) return fail(db, { reachable: true, error: "The archive's video_whoami() answered in an unknown shape", full });
    const w = r.value;
    const stop = interrupted();
    if (stop) return fail(db, { reachable: true, error: stop, full });
    setMeta(db, ARCHIVE_SCHEMA_KEY, String(w.shared_schema)); // SYNC-8: the cache apply refuses while they differ
    let record = recordFromWhoami(db, w, now());
    const schema = { client: SHARED_SCHEMA, archive: w.shared_schema };
    const mustChangePassword = w.must_change_password === true;
    const base = { reachable: true, unauthorized: false, schema, mustChangePassword };
    const gate = schemaGateError(SHARED_SCHEMA, w.shared_schema);
    if (gate) return { ...base, record, ok: false, pulled: false, error: gate, full };
    // An account without the video grant has nothing to pull (the function answers 42501).
    if (!record.grantLevel) return { ...base, record, ok: false, pulled: false, error: "This account has no access to the shared library", full };

    const synced = getMeta(db, SYNCED_SCHEMA_KEY);
    const serverNow = tsMicros(w.server_time);
    const lastPull = tsMicros(getMeta(db, LAST_PULL_KEY));
    const reason = fullRefetchReason({
      requested: full, watermark: record.watermark, syncedSchema: synced == null ? null : Number(synced), client: SHARED_SCHEMA,
      serverNowMs: serverNow == null ? now() : serverNow / 1000, lastPullMs: lastPull == null ? null : lastPull / 1000,
    });
    const t0 = performance.now();
    const pull = await changesSince(c, reason ? null : pullSince(record.watermark));
    log(`sync: ${reason ? `full (${reason})` : "incremental"} pull in ${Math.round(performance.now() - t0)} ms`);
    if (!pull.ok) {
      const out = { ...base, record, ok: false, pulled: false, full: reason != null };
      // SYNC-16: a pull that ran out of time reached the archive; say that, not "can't be reached".
      if (pull.unreachable && pull.error.code === TIMEOUT_CODE) return { ...out, error: TIMEOUT_LINE };
      if (pull.unreachable) return { ...out, reachable: false, error: "The archive can't be reached" };
      if (pull.unauthorized) return { ...out, unauthorized: true, error: refusal(pull, "the pull") };
      if (pull.error.word === "forbidden") {
        // §6.2: a permission error re-reads the grant and updates the Session record.
        const again = await whoami(c);
        if (again.ok && isWhoami(again.value) && !interrupted()) record = recordFromWhoami(db, again.value, now());
        return { ...out, record, error: record.grantLevel ? refusal(pull, "the pull") : "This account no longer has access to the shared library" };
      }
      return { ...out, error: refusal(pull, "the pull") };
    }
    const batch = pull.value as SharedChanges | null;
    if (!batch || typeof batch !== "object") return { ...base, record, ok: false, pulled: false, full: reason != null, error: "The archive's shared_changes_since() answered in an unknown shape" };
    if (batch.shared_schema != null && batch.shared_schema !== SHARED_SCHEMA) {
      return { ...base, record, schema: { client: SHARED_SCHEMA, archive: batch.shared_schema }, ok: false, pulled: false, full: reason != null, error: schemaGateError(SHARED_SCHEMA, batch.shared_schema) };
    }

    // One transaction: the wipe (repair cases), the apply and the record's new watermark stand or fall together; a
    // failure leaves the watermark.
    let applied: ApplySharedResult;
    let freed: FreedIds | null = null;
    const userId = record.userId;
    const heldWatermark = record.watermark;
    try {
      applied = db.transaction(() => {
        // SYNC-7: signed out (or another sign-in started) while the pull was on the wire: apply nothing.
        const stop = interrupted() ?? (readSessionRecord(db)?.userId !== userId ? SIGNED_OUT_DURING_SYNC : null);
        if (stop) throw new Interrupted(stop);
        if (reason) wipeShared(db);
        // SYNC-1: this machine's rows holding a Shared id they are not move away first (thumbnail files renamed below)
        freed = freeCollidingIds(db, batch, { keepThumbnails: !!opts.thumbsDir });
        reconcileBatch(db, batch, { idsFreed: true }); // §2.3: an Unshared Video this batch's Shared Videos match takes the Shared row first (#149)
        const a = applyShared(db, batch, { idsFreed: true });
        dropNoopShelved(db); // #218: a Shelved Artists row the Shared Artists now cover says nothing
        record = updateSessionRecord(db, userId, {
          // The server's watermark, never moved back: an empty pull answers `p_since` (watermark − 5 min), and keeping
          // that would walk the window back 5 minutes per Sync (a full refetch starts over from the server's).
          // Never past the archive's clock at this pull (SYNC-13).
          watermark: clampWatermark(reason ? (a.watermark ?? null) : laterOf(heldWatermark, a.watermark), batch.server_time ?? w.server_time),
          // This machine's clock, not the archive's: the focus trigger compares it with the browser's clock (§6.4).
          lastSyncAt: new Date(now()).toISOString(),
        })!;
        setMeta(db, SYNCED_SCHEMA_KEY, String(SHARED_SCHEMA));
        if (w.server_time) setMeta(db, LAST_PULL_KEY, w.server_time); // SYNC-10
        return a;
      })();
    } catch (e) {
      if (e instanceof Interrupted) return { ...base, record: readSessionRecord(db), ok: false, pulled: false, full: reason != null, error: e.message };
      return { ...base, record, ok: false, pulled: false, full: reason != null, error: `Sync failed, nothing was applied: ${(e as Error)?.message ?? e}` };
    }
    if (opts.thumbsDir && freed) renameThumbnails(opts.thumbsDir, (freed as FreedIds).videos);
    // The retired import's follow-ups (Unshared Videos only) when archive rows changed; a full refetch always runs
    // them, as its wipe left the search index behind. They never fail the Sync: its rows are already in.
    if (reason || touchedArchive(applied)) {
      try {
        await runArchiveFollowUps(db, { cacheDir: opts.cacheDir });
      } catch (e) {
        warn(`sync: follow-ups after the pull failed: ${(e as Error)?.message ?? e}`);
      }
    }
    // The second half (§6.5): posters, 4 at a time, while the token lives. A failure here never fails the Sync.
    let posters: PosterDownloadResult | null = null;
    if (opts.thumbsDir) {
      try {
        posters = await downloadPosters(db, endpoint, accessToken, { thumbsDir: opts.thumbsDir, fetchImpl: opts.fetchImpl, now, expMs: exp == null ? null : exp * 1000 });
      } catch (e) {
        warn(`sync: poster download failed: ${(e as Error)?.message ?? e}`);
      }
    }
    log(`sync: done in ${Math.round(performance.now() - t0)} ms, posters ${JSON.stringify(posters)}`);
    return { ...base, record, ok: true, pulled: true, error: null, full: reason != null, applied, posters };
  };
  return coalesce(once, (a, b) => ({ accessToken: b.accessToken, full: a.full === true || b.full === true }));
}

export type SyncRunner = ReturnType<typeof createSync>;
