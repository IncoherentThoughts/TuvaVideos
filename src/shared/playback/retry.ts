// What the Playback session does when its element reports an error: the one retry policy of both Players (docs/tv-spec.md
// 6.6, audit TV-2; docs/playback-architecture.md § Playback session; #281). Pure.
//
// A lost Library Server or a dropped stream is transient: retry the same Copy with backoff and play on once the server
// answers again. A Copy that keeps failing over the network while the server answers is "Copy unavailable"; one that
// keeps failing to decode is failed (the codecs message). Web also asks for the file: a 503 is a Fallback not made yet
// (prepare it) or the drive hiccuping (EIO: try the same Copy twice more, 1.5 s apart).

/** `MediaError.code` values (the constants are not on every engine's global). */
export const MEDIA_ERR_ABORTED = 1
export const MEDIA_ERR_NETWORK = 2

/** Network errors in a row, with the server answering, before the Copy counts as unavailable (not failed). */
export const NET_TRIES_WITH_SERVER = 4
/** The one retry of a Copy that failed to decode while the server answered (a drive hiccup can look like one). */
export const DECODE_RETRY_MS = 1500

/** The wait before network retry `n` (1-based): 1.5, 3, 5, 8, 12, then every 15 s. */
export function retryDelayMs(n: number): number {
  const steps = [1500, 3000, 5000, 8000, 12000]
  return n > steps.length ? 15000 : steps[Math.max(0, n - 1)]!
}

/** The retry policy's numbers, the same on both Players (#281). */
export interface RetrySettings {
  /** Network errors in a row, the server answering, before the Copy is unavailable (4). */
  netTries: number
  /** The one decode retry's wait (1.5 s). */
  decodeRetryMs: number
  /** On a 503 for the file with its Fallback made: this many more tries of the same Copy (2)… */
  hiccupTries: number
  /** …this far apart (1.5 s). */
  hiccupMs: number
}

export const RETRY: RetrySettings = { netTries: NET_TRIES_WITH_SERVER, decodeRetryMs: DECODE_RETRY_MS, hiccupTries: 2, hiccupMs: 1500 }

export interface PlayErrorFacts {
  /** The probe was answered just now (TV: `GET /api/videos/:id`; web: the file's first byte). */
  serverAnswered: boolean
  /** The element's `error.code`, null when there is none. */
  code: number | null
  /**
   * The Copy is still there. TV: still Available and not Missing (from the fresh answer, else the last known one). Web:
   * its file answered 2xx (a 404 is a Copy gone Missing).
   */
  intact: boolean
  /** Web (the file is asked for): its status. */
  fileStatus?: number
  /** Web, on a 503 only: false when the Copy's Fallback is not made yet. */
  fallbackReady?: boolean
  /** The decode retry was already spent on this Copy. */
  decodeRetried: boolean
  /** Network retries already made in a row while the server answered (reset when a load reaches its metadata). */
  netTries: number
  /**
   * Retries made while the server did not answer (reset when a load reaches its metadata). Counted apart from
   * `netTries`: an outage (the Mac asleep) must not spend the budget a stream error gets once the server is back.
   */
  outageTries: number
  /** Web: 503 retries already made in a row on this Copy (reset when a load reaches its metadata). */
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

export function onPlayError(f: PlayErrorFacts, p: RetrySettings = RETRY): PlayErrorAction {
  // the server is gone for now: keep trying, whatever the element says
  if (!f.serverAnswered) return { t: "retry", ms: retryDelayMs(f.outageTries + 1), kind: "outage" }
  if (f.fileStatus === 503) {
    // web: a Fallback not made yet, else the drive hiccuping
    if (f.fallbackReady === false) return { t: "prepare" }
    return f.hiccupTries < p.hiccupTries ? { t: "retry", ms: p.hiccupMs, kind: "hiccup" } : { t: "lose", failed: true }
  }
  if (!f.intact) return { t: "lose", failed: false } // the Root unmounted or the file went Missing
  if (f.code === MEDIA_ERR_NETWORK || f.code === MEDIA_ERR_ABORTED) {
    return f.netTries < p.netTries ? { t: "retry", ms: retryDelayMs(f.netTries + 1), kind: "net" } : { t: "lose", failed: false }
  }
  return !f.decodeRetried ? { t: "retry", ms: p.decodeRetryMs, kind: "decode" } : { t: "lose", failed: true }
}
