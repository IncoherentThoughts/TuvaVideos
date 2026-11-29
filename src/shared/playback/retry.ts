// What the Playback session does when its element reports an error: the one retry policy (docs/tv-spec.md 6.6, audit
// TV-2; docs/playback-architecture.md § Playback session), configured per side by `RetrySettings`. Pure.
//
// TV (moved here from src/tv/playRetry.ts, #268): a lost Library Server or a dropped stream is transient: retry the same
// Copy with backoff and play on once the server answers again. Only a Copy that keeps failing while the server answers
// (a decode error, a format the TV cannot play) is marked failed, with the "did not play (codecs)" message.
//
// Web: the file is asked for (one byte). A 503 is either a Fallback not made yet (prepare it) or the drive hiccuping
// (EIO: try the same Copy twice more, 1.5 s apart); any other answer, or none, loses the Copy as failed.

/** `MediaError.code` values (the constants are not on every engine's global). */
export const MEDIA_ERR_ABORTED = 1
export const MEDIA_ERR_NETWORK = 2

/** Network errors in a row, with the server answering, before the Copy counts as unavailable (not failed). TV. */
export const NET_TRIES_WITH_SERVER = 4
/** The one retry of a Copy that failed to decode while the server answered (a drive hiccup can look like one). TV. */
export const DECODE_RETRY_MS = 1500

/** The wait before network retry `n` (1-based): 1.5, 3, 5, 8, 12, then every 15 s. */
export function retryDelayMs(n: number): number {
  const steps = [1500, 3000, 5000, 8000, 12000]
  return n > steps.length ? 15000 : steps[Math.max(0, n - 1)]!
}

/** The retry policy's settings: the one planned difference between the Players (Map #265). */
export interface RetrySettings {
  /**
   * How the session asks why the element failed. `"video"`: refresh the Video (did the server answer; is the Copy
   * still Available and not Missing) — TV. `"file"`: ask for the file's first byte, and on a 503 the Copy's info
   * (is its Fallback made) — web.
   */
  probe: "video" | "file"
  /** Retry with the outage backoff while the server does not answer (TV). Off: the Copy is lost as failed (web). */
  outageBackoff: boolean
  /** Network errors in a row, the server answering, before the Copy is unavailable (TV 4). */
  netTries: number
  /** The one decode retry's wait; null: no decode retry (web asks the file instead). */
  decodeRetryMs: number | null
  /** On a 503 for the file with its Fallback made: this many more tries of the same Copy (web 2)… */
  hiccupTries: number
  /** …this far apart (web 1.5 s). */
  hiccupMs: number
}

export const TV_RETRY: RetrySettings = { probe: "video", outageBackoff: true, netTries: NET_TRIES_WITH_SERVER, decodeRetryMs: DECODE_RETRY_MS, hiccupTries: 0, hiccupMs: 0 }
export const WEB_RETRY: RetrySettings = { probe: "file", outageBackoff: false, netTries: 0, decodeRetryMs: null, hiccupTries: 2, hiccupMs: 1500 }

export interface PlayErrorFacts {
  /** The probe was answered just now (TV: `GET /api/videos/:id`; web: the file's first byte). */
  serverAnswered: boolean
  /** The element's `error.code`, null when there is none. */
  code: number | null
  /** The Copy is still Available and not Missing (from the fresh answer, else the last known one). Web: true. */
  intact: boolean
  /** Probe `"file"` only: the file's status. */
  fileStatus?: number
  /** Probe `"file"`, on a 503 only: false when the Copy's Fallback is not made yet. */
  fallbackReady?: boolean
  /** The decode retry was already spent on this Copy. */
  decodeRetried: boolean
  /** Network retries already made in a row while the server answered (reset when a load succeeds). */
  netTries: number
  /**
   * Retries made while the server did not answer (reset when a load succeeds). Counted apart from `netTries`: an
   * outage (the Mac asleep) must not spend the budget a stream error gets once the server is back.
   */
  outageTries: number
  /** Web: 503 retries already made on this Copy (never reset while the Player is open). */
  hiccupTries: number
}

/** Which counter a retry spends: `outage` and `net` say "reconnecting". */
export type RetryKind = "outage" | "net" | "decode" | "hiccup"

export type PlayErrorAction =
  /** Try the same Copy again after `ms`. */
  | { t: "retry"; ms: number; kind: RetryKind }
  /** Give the Copy up: fail over to the next one, else "Copy unavailable" (`failed` false) or the codecs message. */
  | { t: "lose"; failed: boolean }
  /** The Copy's Fallback is not made yet (web): load it again through prepare. */
  | { t: "prepare" }

export function onPlayError(f: PlayErrorFacts, p: RetrySettings = TV_RETRY): PlayErrorAction {
  if (!f.serverAnswered) {
    // the server is gone for now: keep trying (TV); web gives the Copy up
    return p.outageBackoff ? { t: "retry", ms: retryDelayMs(f.outageTries + 1), kind: "outage" } : { t: "lose", failed: true }
  }
  if (f.fileStatus !== undefined) {
    // the file was asked for (web): only a 503 is worth another look
    if (f.fileStatus !== 503) return { t: "lose", failed: true }
    if (f.fallbackReady === false) return { t: "prepare" }
    return f.hiccupTries < p.hiccupTries ? { t: "retry", ms: p.hiccupMs, kind: "hiccup" } : { t: "lose", failed: true }
  }
  if (!f.intact) return { t: "lose", failed: false } // the Root unmounted or the file went Missing
  if (f.code === MEDIA_ERR_NETWORK || f.code === MEDIA_ERR_ABORTED) {
    return f.netTries < p.netTries ? { t: "retry", ms: retryDelayMs(f.netTries + 1), kind: "net" } : { t: "lose", failed: false }
  }
  return p.decodeRetryMs != null && !f.decodeRetried ? { t: "retry", ms: p.decodeRetryMs, kind: "decode" } : { t: "lose", failed: true }
}
