import { afterEach, beforeEach, expect, test } from "bun:test"
import { EDGE_PX, Glow, W, H, WELL, backdropStill, drawShade, parseHex } from "../src/tv/glow"

test("backdrop holds still while the OSD is up or any zone but the video is focused", () => {
  expect(backdropStill(false, "video")).toBe(false)
  expect(backdropStill(true, "video")).toBe(true)
  for (const z of ["buttons", "scrub", "chapters", "copies", "qualities"]) {
    expect(backdropStill(false, z)).toBe(true)
    expect(backdropStill(true, z)).toBe(true)
  }
})

// A stubbed rAF (callbacks kept by id) and a canvas whose context records its fills.
let pending: Map<number, FrameRequestCallback>
let nextId: number
let fills: string[]
const g = globalThis as unknown as Record<string, unknown>
const saved = { raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame }

beforeEach(() => {
  pending = new Map()
  nextId = 1
  fills = []
  g.requestAnimationFrame = (cb: FrameRequestCallback) => (pending.set(nextId, cb), nextId++)
  g.cancelAnimationFrame = (id: number) => void pending.delete(id)
})
afterEach(() => {
  g.requestAnimationFrame = saved.raf
  g.cancelAnimationFrame = saved.caf
})

const ctx = () => {
  const c: Record<string, unknown> = {
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
    save() {},
    restore() {},
    translate() {},
    scale() {},
    fillRect() {
      fills.push(String(c.fillStyle))
    },
  }
  return c
}
const canvas = () => ({ width: 0, height: 0, classList: { add() {} }, getContext: () => ctx() }) as unknown as HTMLCanvasElement

/** Runs the pending rAF callbacks at `now` (they may schedule the next). */
const frame = (now: number) => {
  const cbs = [...pending.values()]
  pending.clear()
  cbs.forEach((cb) => cb(now))
}

/** Feeds frames 16.7 ms apart until the Glow has drawn (Cadence draws every n-th refresh). */
const run = (from: number, n: number) => {
  let t = from
  for (let i = 0; i < n; i++) frame((t += 1000 / 60))
  return t
}

test("pause cancels the rAF and draws nothing; resume schedules again", () => {
  const glow = new Glow(canvas(), "k-pause", () => 0)
  expect(pending.size).toBe(1)
  glow.pause()
  expect(pending.size).toBe(0)
  glow.pause() // idempotent
  expect(pending.size).toBe(0)
  glow.resume()
  expect(pending.size).toBe(1)
  glow.resume() // not scheduled twice
  expect(pending.size).toBe(1)
  glow.stop()
  expect(pending.size).toBe(0)
  glow.resume() // a stopped Glow stays stopped
  expect(pending.size).toBe(0)
})

test("resume restarts the clock: the easing does not jump over the pause", () => {
  const glow = new Glow(canvas(), "k-ease", () => 0) as unknown as {
    shown: { orbs: number[][]; ground: number[] } | null
    target: unknown
    last: number
    pause(): void
    resume(): void
    stop(): void
  }
  // a known target and shown state, no strip needed
  const orb = () => [0, 0, 0]
  const state = { orbs: [orb(), orb(), orb(), orb(), orb(), orb()], ground: [0, 0, 0] }
  glow.target = { orbs: state.orbs.map(() => [255, 255, 255]), ground: [255, 255, 255] }
  glow.shown = state
  let t = run(1000, 8)
  expect(glow.last).toBeGreaterThan(0)
  const before = state.ground[0]!
  glow.pause()
  glow.resume()
  expect(glow.last).toBe(0) // dt is 0 on the first frame after resume
  t += 60_000 // a long hold
  t = run(t, 4)
  // the first drawn frame after resume had dt 0, then normal steps: nowhere near a minute of easing
  expect(state.ground[0]!).toBeGreaterThanOrEqual(before)
  expect(state.ground[0]!).toBeLessThan(before + 0.2 * 255)
  glow.stop()
})

test("no canvas draws while paused", () => {
  const glow = new Glow(canvas(), "k-draws", () => 0) as unknown as { target: unknown; pause(): void; resume(): void; stop(): void }
  glow.target = { orbs: [0, 1, 2, 3, 4, 5].map(() => [10, 20, 30]), ground: [1, 2, 3] }
  let t = run(0, 6)
  const drawn = fills.length
  expect(drawn).toBeGreaterThan(0)
  glow.pause()
  run(t, 30)
  expect(fills.length).toBe(drawn)
  glow.resume()
  run(t + 1000, 6)
  expect(fills.length).toBeGreaterThan(drawn)
  glow.stop()
})

test("parseHex reads the stylesheet's #rrggbb and #rgb; anything else falls back to the well", () => {
  expect(parseHex("#0d0c0b")).toEqual([13, 12, 11])
  expect(parseHex(" #FFF ")).toEqual([255, 255, 255])
  expect(parseHex("rgb(1 2 3)")).toEqual(WELL)
  expect(parseHex("")).toEqual(WELL)
})

test("drawShade covers the whole canvas: four vignette fades, the tint, then the left edge", () => {
  const rects: number[][] = []
  const styles: unknown[] = []
  let depth = 0
  const g = {
    globalCompositeOperation: "",
    fillStyle: null as unknown,
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
    save: () => void depth++,
    restore: () => void depth--,
    translate() {},
    scale() {},
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push([x, y, w, h])
      styles.push(g.fillStyle)
    },
  }
  drawShade(g as unknown as CanvasRenderingContext2D, WELL, EDGE_PX / 720)
  expect(g.globalCompositeOperation).toBe("source-over")
  expect(depth).toBe(0) // every transform undone
  expect(rects.length).toBe(6)
  // the tint fills the canvas; the edge fade spans EDGE_PX of a 720 px column
  expect(rects[4]).toEqual([0, 0, W, H])
  expect(rects[5]![2]).toBeCloseTo((EDGE_PX / 720) * W)
  drawShade(g as unknown as CanvasRenderingContext2D, WELL, 0)
  expect(rects.length).toBe(11) // no edge fade when its width is 0
})
