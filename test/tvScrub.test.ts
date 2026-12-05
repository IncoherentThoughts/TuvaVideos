// The TV Player's scrub preview (docs/tv-spec.md 6.3, #288): pure state, the idle-gap commit, Back. The zone keys are in tv-player.test.ts.
import { describe, expect, test } from "bun:test"
import { keyframeSeekTarget } from "../src/shared/playerMath"
import { SCRUB_COMMIT_MS, cancel, commitTarget, due, step } from "../src/tv/scrubPreview"

describe("scrub preview (spec 6.3)", () => {
  test("the first step starts from the playhead, later ones from the preview; the origin is kept", () => {
    const a = step(null, 1, 10, 0, 100, 600)
    expect(a).toEqual({ origin: 100, at: 110, lastStepAt: 0 })
    const b = step(a, 1, 30, 250, 103, 600) // the video played on: the playhead no longer counts
    expect(b).toEqual({ origin: 100, at: 140, lastStepAt: 250 })
    const c = step(b, -1, 10, 500, 104, 600)
    expect(c).toEqual({ origin: 100, at: 130, lastStepAt: 500 })
  })

  test("the preview is clamped to [0, duration]", () => {
    expect(step(null, -1, 60, 0, 20, 600).at).toBe(0)
    expect(step(null, 1, 60, 0, 580, 600).at).toBe(600)
    expect(step(step(null, 1, 60, 0, 580, 600), 1, 60, 250, 581, 600).at).toBe(600)
    expect(step(null, 1, 60, 0, 580, null).at).toBe(640) // duration unknown: only the start bounds it
    expect(step(null, 1, 10, 0, 700, 600)).toEqual({ origin: 600, at: 600, lastStepAt: 0 })
  })

  test("the commit is due only after the idle gap since the last step", () => {
    const a = step(null, 1, 10, 1000, 0, 600)
    expect(due(a, 1000)).toBe(false)
    expect(due(a, 1000 + SCRUB_COMMIT_MS - 1)).toBe(false)
    expect(due(a, 1000 + SCRUB_COMMIT_MS)).toBe(true)
    const b = step(a, 1, 10, 1000 + SCRUB_COMMIT_MS - 1, 0, 600) // a step just before the gap restarts it
    expect(due(b, 1000 + SCRUB_COMMIT_MS)).toBe(false)
    expect(due(null, 99999)).toBe(false)
    expect(SCRUB_COMMIT_MS).toBeGreaterThanOrEqual(500)
    expect(SCRUB_COMMIT_MS).toBeLessThanOrEqual(1000)
  })

  test("the commit target snaps to a keyframe from the origin, so a small scrub still moves", () => {
    const kf = [0, 10, 20, 30, 40, 50]
    const p = step(null, 1, 2, 0, 20, 60) // 20 -> 22: the nearest keyframe is 20, where it started
    const to = commitTarget(p, kf)!
    expect(to).toBe(keyframeSeekTarget(22, kf, 20))
    expect(to).toBeGreaterThan(20.5)
    const back = step(null, -1, 2, 0, 20.2, 60)
    expect(commitTarget(back, kf)!).toBeLessThan(20)
  })

  test("no index: the preview itself; back at the origin or no preview: no seek", () => {
    const p = step(null, 1, 10, 0, 100, 600)
    expect(commitTarget(p, null)).toBe(110)
    expect(commitTarget(p, [])).toBe(110)
    expect(commitTarget(step(p, -1, 10, 250, 101, 600), [0, 100, 200])).toBeNull()
    expect(commitTarget(null, [0, 10])).toBeNull()
  })

  test("Back cancels: no preview, nothing to commit", () => {
    const p = step(null, 1, 10, 0, 100, 600)
    expect(cancel(p)).toBeNull()
    expect(commitTarget(cancel(p), [0, 100])).toBeNull()
  })
})
