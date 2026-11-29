// What a Playback session is given (docs/playback-architecture.md § Playback session): the video element as a narrow
// port, the server calls playback makes, a clock, and the per-side settings. A real <video> satisfies VideoPort; the
// tests in test/playbackSession.test.ts use fakes for all of them.

import { bestCopy, nextCopy } from "../copies"
import type { PrepareResult } from "../prepare"
import type { CopyDto, KeyframeStatusDto, VideoDto } from "../types"
import { TV_RETRY, WEB_RETRY, type RetrySettings } from "./retry"

/** The `<video>` members the session touches, and nothing else. hls.js (web) vs native HLS (TV) stays on the Player's side. */
export interface VideoPort {
  src: string
  currentTime: number
  readonly paused: boolean
  readonly error: { readonly code: number } | null
  readonly readyState: number
  readonly duration: number
  play(): Promise<void>
  pause(): void
  load(): void
  /** Whether a source is set: an error on an emptied element is not a Copy's. */
  getAttribute(name: "src"): string | null
  /** Empties the element when no Copy is left (then `load()`). */
  removeAttribute(name: "src"): void
  addEventListener(type: string, listener: (e: Event) => void): void
  removeEventListener(type: string, listener: (e: Event) => void): void
}

/**
 * The server calls the session makes. One adapter per side, built on its own client (`src/web/playbackServer.ts`,
 * `src/tv/playbackServer.ts`). Live-stream answers join it with #269. What is asked after a media error is per side
 * (`RetrySettings.probe`): the TV refreshes the Video; web asks for the file, then the Copy's info, and waits out a
 * Fallback. Each adapter implements its side's optional calls.
 */
export interface PlaybackServer {
  /** `GET /api/copies/:id/keyframes` for this Copy (the web adapter routes a Home Server Copy's negative id). */
  keyframes(copyId: number): Promise<KeyframeStatusDto>
  /**
   * `POST /api/videos/:id/resume`, fire and forget (a write that cannot be sent is lost: Resume is rewritten every 5 s;
   * the web adapter also queues it in the outbox while the Home Server is away). `leaving`: the page is going away or
   * hidden, so the write must survive it (web: `sendBeacon`; TV: the same keepalive fetch as any write).
   */
  saveResume(w: ResumeWrite, leaving: boolean): void
  /** TV (`probe: "video"`): `GET /api/videos/:id`, refreshing the Video; null when the server does not answer. */
  video?(videoId: string): Promise<VideoDto | null>
  /** Web (`probe: "file"`): the status of a one-byte Range request for the Copy's file; null when nothing answers. */
  fileStatus?(copyId: number): Promise<number | null>
  /** Web: `GET /api/copies/:id`, its body parsed whatever the status (as the Player did); null when nothing answers. */
  copyInfo?(copyId: number): Promise<CopyDto | null>
  /** Web: wait out the Copy's Fallback (`awaitCopy`, spec 3.4), sleeping on the session's clock. */
  prepare?(copyId: number, w: PrepareWait): Promise<PrepareResult>
}

/** What a Fallback wait is given by the session. */
export interface PrepareWait {
  sleep(ms: number): Promise<void>
  cancelled(): boolean
  /** The Fallback's progress, 0..1, or null when unknown: the session shows `preparing`. */
  onProgress(progress: number | null): void
}

/** A transient message and how long it shows (no `ms`: the Player's default). */
export interface Said {
  text: string
  ms?: number
}

/**
 * Which Copies a play may use, in what order, and what is said on a switch. One per side, because each ranks by its
 * own Playback profile and words its own messages (`src/web/playbackCopies.ts`, `src/tv/playbackCopies.ts`).
 */
export interface CopyRules {
  /** The Copies of the Video a Copy id is looked up in (web: this Mac's, then the Home Server's). */
  copies(video: VideoDto): CopyDto[]
  /** The Preferred Copy, skipping `skip`; null: none (`open`, and a Copy coming back after "Copy unavailable"). */
  best(video: VideoDto, skip: ReadonlySet<number>): CopyDto | null
  /** Where to fail over to when `lostId` is lost: never `lostId`, never a failed Copy. */
  next(video: VideoDto, lostId: number, failed: ReadonlySet<number>): CopyDto | null
  /** Said when failing over to `c`. */
  switching(c: CopyDto): Said
  /** Said when the user picks a Copy (undefined: not in the Video). */
  picked(c: CopyDto | undefined): Said
  /** Said when `c` plays again after "Copy unavailable". */
  back(c: CopyDto): Said
}

/** The rules of a session given none: the Video's own Copies in their order. Tests of the core only. */
export const plainCopyRules: CopyRules = {
  copies: (v) => v.copies,
  best: (v, skip) => bestCopy(v.copies, skip),
  next: (v, lostId, failed) => nextCopy(v.copies, lostId, failed),
  switching: (c) => ({ text: `Switching to Copy ${c.id}` }),
  picked: (c) => ({ text: `Copy ${c?.id ?? "?"}` }),
  back: (c) => ({ text: `Copy ${c.id} available again` }),
}

/** One Resume write: the position as stored (`storedResume`), and the Copy it was playing (null: none, or not named). */
export interface ResumeWrite {
  videoId: string
  resumeS: number
  copyId: number | null
}

/** Timers. Real ones by default; tests pass a manual clock so the 3 s Keyframe poll runs instantly. */
export interface Clock {
  sleep(ms: number): Promise<void>
  now(): number
}

export const realClock: Clock = {
  sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
  now: () => Date.now(),
}

/** The per-side differences, named. Every row is in docs/playback-architecture.md § Settings known so far. */
export interface PlaybackSettings {
  /**
   * `stop()` (no Copy left, the Home Server down) lets go of the Copy id too: TV forgets it (`copyId` null, so a late
   * error or Resume write names no Copy); web keeps it (Retry on "Home Server unreachable" reloads it). Drift, kept.
   */
  releaseCopyOnStop: boolean
  /**
   * A Home Server Copy (negative id) is named in a Resume write. Web: no, `copyId` is null (the Resume position is the
   * Video's, and the Home Server's id means nothing to this server); TV: yes. Drift, kept.
   */
  resumeNamesHomeCopy: boolean
  /** The retry policy (src/shared/playback/retry.ts): TV's outage backoff and decode retry, web's 503 retry. */
  retry: RetrySettings
  /**
   * A Copy that needs a Fallback (`needsPrepare`) waits for it, shown `preparing` (web). TV: never; its server makes
   * Fallbacks at scan time, and a Copy the TV cannot play as-is plays as a Live stream.
   */
  prepareFallbacks: boolean
  /**
   * The library moved and the playing Copy is no longer Available (`copiesChanged`): TV loses it only once `ready`;
   * web in any phase but "unavailable" and "failed" (also while loading, preparing or "homedown"). Drift, kept.
   */
  loseOnlyWhenReady: boolean
}

export const WEB_SETTINGS: PlaybackSettings = { releaseCopyOnStop: false, resumeNamesHomeCopy: false, retry: WEB_RETRY, prepareFallbacks: true, loseOnlyWhenReady: false }
export const TV_SETTINGS: PlaybackSettings = { releaseCopyOnStop: true, resumeNamesHomeCopy: true, retry: TV_RETRY, prepareFallbacks: false, loseOnlyWhenReady: true }

/** The Keyframe index poll (spec 4.1): a Copy being indexed (202) is asked again every 3 s, at most 60 times. */
export const KEYFRAME_TRIES = 60
export const KEYFRAME_POLL_MS = 3000
