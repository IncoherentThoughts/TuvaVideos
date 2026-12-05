// The Player's scrub preview (docs/tv-spec.md 6.3, #288): Left/Right, held arrows and MediaRewind/FastForward move a
// preview time with a strip thumbnail over the bar instead of the video, the way YouTube's TV app scrubs; the video
// plays on where it is, and one keyframe-snapped seek lands SCRUB_COMMIT_MS after the last step (Enter: at once; Back:
// none). Pure: the Player keeps the state, the clock and the timer.
import { keyframeSeekTarget } from "../shared/playerMath"

/** The idle gap after the last step before the preview is committed with one seek (tune on the TV). */
export const SCRUB_COMMIT_MS = 700

export interface ScrubPreview {
  /** Where the playhead was when the preview started: a relative seek from here always moves. */
  origin: number
  /** The preview time (s). */
  at: number
  /** When the last step was taken (ms, the caller's clock). */
  lastStepAt: number
}

const clamp = (t: number, duration: number | null): number => Math.max(0, duration != null && Number.isFinite(duration) ? Math.min(duration, t) : t)

/**
 * One step of `stepS` seconds in `dir` at `now`: the first step starts from `playhead`, later ones from the preview;
 * the origin is kept across steps. The preview stays inside [0, duration].
 */
export function step(s: ScrubPreview | null, dir: 1 | -1, stepS: number, now: number, playhead: number, duration: number | null): ScrubPreview {
  const origin = s?.origin ?? clamp(playhead, duration)
  const from = s?.at ?? origin
  return { origin, at: clamp(from + dir * stepS, duration), lastStepAt: now }
}

/** Is the preview due its commit at `now` (the idle gap since the last step has passed)? */
export const due = (s: ScrubPreview | null, now: number): boolean => s != null && (now < s.lastStepAt || now - s.lastStepAt >= SCRUB_COMMIT_MS)

/**
 * The seek a commit makes: the preview snapped to the Copy's keyframes (`from` the origin, so a small scrub still
 * moves), or the preview itself while there is no index. Null: nothing to seek (no preview, or back at the origin).
 */
export function commitTarget(s: ScrubPreview | null, keyframes: readonly number[] | null | undefined): number | null {
  if (!s || s.at === s.origin) return null
  return keyframes?.length ? keyframeSeekTarget(s.at, keyframes, s.origin) : s.at
}

/** Back while previewing: the preview goes, no seek. */
export const cancel = (_s: ScrubPreview | null): null => null
