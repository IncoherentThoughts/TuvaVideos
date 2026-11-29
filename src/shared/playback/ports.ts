// What a Playback session is given (docs/playback-architecture.md § Playback session): the video element as a narrow
// port, the server calls playback makes, a clock, and the per-side settings. A real <video> satisfies VideoPort; the
// tests in test/playbackSession.test.ts use fakes for all of them.

import type { KeyframeStatusDto } from "../types"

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
  addEventListener(type: string, listener: (e: Event) => void): void
  removeEventListener(type: string, listener: (e: Event) => void): void
}

/**
 * The server calls the session makes. One adapter per side, built on its own client (`src/web/playbackServer.ts`,
 * `src/tv/playbackServer.ts`). #266 needs only the Keyframe index; refreshing the Video, Resume writes, Fallback
 * readiness and Live-stream answers join it with #267–#270.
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
}

export const WEB_SETTINGS: PlaybackSettings = { releaseCopyOnStop: false, resumeNamesHomeCopy: false }
export const TV_SETTINGS: PlaybackSettings = { releaseCopyOnStop: true, resumeNamesHomeCopy: true }

/** The Keyframe index poll (spec 4.1): a Copy being indexed (202) is asked again every 3 s, at most 60 times. */
export const KEYFRAME_TRIES = 60
export const KEYFRAME_POLL_MS = 3000
