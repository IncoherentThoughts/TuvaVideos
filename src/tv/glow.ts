// The lyrics backdrop following the playhead (docs/tv-spec.md 6.2): orbs of colour flowing over a dark ground, drawn
// into a tiny canvas (W x H) that the stylesheet stretches over the column. The scrub strip (one image, up to 100
// frames) is sampled once (hues.ts); every RETARGET_MS the colours at the playhead are blended from the frames around
// it, and every frame the shown colours ease towards them (TAU_S), so neither playing, scrubbing nor reopening the
// column ever cuts. The cost is a few gradients on a few thousand pixels about 30 times a second; no frame is shown.
// The vignette, tint and edge fade are drawn into the same canvas (drawShade), so the column is two composited layers:
// this canvas and the text over it (styles.css).
// Frames are drawn every n-th display refresh (Cadence), not on a millisecond gate: a 33 ms gate against 60 Hz refreshes
// 33.3 ms apart let any timestamp jitter push a frame to the next refresh, alternating 33 and 50 ms frames (a judder).
import type { StripDto } from "../shared/types"
import { ORBS, SAMPLE_N, colorsAt, ease, frameColors, groundColor, orbColor, samplePixels, stripColors, type FrameColors, type Rgb } from "./hues"

/** The canvas, in pixels: stretched over the column, the gradients stay smooth. */
export const W = 90
export const H = 120
/** Time constant of the colours easing towards the playhead's (seconds), how often those are re-blended, the frame interval aimed at. */
export const TAU_S = 6
export const RETARGET_MS = 500
export const FRAME_MS = 33

/** The backdrop holds still (spec 6.2 Cost) while the OSD is up, a list is open or a scrub is under way: any zone but the video's. */
export const backdropStill = (osdOn: boolean, zone: string): boolean => osdOn || zone !== "video"

/** The column's ground (`--well` in styles.css), used when the stylesheet's value cannot be read as #rrggbb. */
export const WELL: Rgb = [13, 12, 11]
/** The dark fade at the column's left edge, in CSS pixels (it meets the video's own fade). */
export const EDGE_PX = 160

/** `#rrggbb` (or `#rgb`) to Rgb; anything else gives `fallback`. Pure. */
export function parseHex(css: string, fallback: Rgb = WELL): Rgb {
  const s = css.trim()
  const m6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(s)
  if (m6) return [parseInt(m6[1]!, 16), parseInt(m6[2]!, 16), parseInt(m6[3]!, 16)]
  const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s)
  if (m3) return [parseInt(m3[1]! + m3[1]!, 16), parseInt(m3[2]! + m3[2]!, 16), parseInt(m3[3]! + m3[3]!, 16)]
  return fallback
}

/**
 * The vignette, tint and left-edge fade over the orbs, drawn into the canvas itself (they were three stacked
 * full-column layers in the stylesheet, which the TV composited on every frame anything changed). `edge` is the fade's
 * width as a fraction of the canvas. The gradients are smooth, so the tiny canvas stretched over the column loses nothing.
 */
export function drawShade(g: CanvasRenderingContext2D, well: Rgb, edge: number, w = W, h = H) {
  g.globalCompositeOperation = "source-over"
  // vignette: four elliptical fades towards the ground (top, bottom, left, right)
  const ellipse = (cx: number, cy: number, rx: number, ry: number, a: number) => {
    g.save()
    g.translate(cx, cy)
    g.scale(rx, ry)
    const grad = g.createRadialGradient(0, 0, 0, 0, 0, 1)
    grad.addColorStop(0, rgba(well, 0))
    grad.addColorStop(1, rgba(well, a))
    g.fillStyle = grad
    g.fillRect(-cx / rx, -cy / ry, w / rx, h / ry)
    g.restore()
  }
  ellipse(w / 2, 0, 0.7 * w, 0.6 * h, 0.2)
  ellipse(w / 2, h, 0.7 * w, 0.6 * h, 0.2)
  ellipse(0, h / 2, 0.4 * w, 0.8 * h, 0.16)
  ellipse(w, h / 2, 0.4 * w, 0.8 * h, 0.16)
  // tint: darker towards the foot
  const tint = g.createLinearGradient(0, 0, 0, h)
  tint.addColorStop(0, rgba(well, 0.13))
  tint.addColorStop(1, rgba(well, 0.38))
  g.fillStyle = tint
  g.fillRect(0, 0, w, h)
  // the left edge fades into the ground
  if (edge > 0) {
    const fade = g.createLinearGradient(0, 0, edge * w, 0)
    fade.addColorStop(0, rgba(well, 1))
    fade.addColorStop(1, rgba(well, 0))
    g.fillStyle = fade
    g.fillRect(0, 0, edge * w, h)
  }
}

/**
 * Which display refreshes to draw on: every n-th, n the refreshes nearest FRAME_MS (2 at 60 Hz, 4 at 120 Hz, 1 when the
 * page only gets 30), so the frames are evenly spaced. The refresh interval is a running average of the rAF steps.
 */
export class Cadence {
  private refreshMs = 1000 / 60
  private prev = 0
  private count = 0

  constructor(private frameMs = FRAME_MS) {}

  /** Called on every rAF with its timestamp: true when this one is drawn. */
  due(now: number): boolean {
    const d = now - this.prev
    this.prev = now
    if (d > 0 && d < 100) this.refreshMs += (d - this.refreshMs) * 0.05 // a stall (hidden page, GC) is not a refresh rate
    if (++this.count < Math.max(1, Math.round(this.frameMs / this.refreshMs))) return false
    this.count = 0
    return true
  }
}

/** Where each orb (in REGIONS order: top row of the frame, then bottom) wanders, as fractions of the canvas; seconds a cycle. */
const PATHS = [
  { x: 0.18, y: 0.16, ax: 0.16, ay: 0.09, px: 31, py: 23, r: 0.53 },
  { x: 0.6, y: 0.1, ax: 0.2, ay: 0.08, px: 37, py: 29, r: 0.47 },
  { x: 0.88, y: 0.36, ax: 0.1, ay: 0.12, px: 27, py: 41, r: 0.53 },
  { x: 0.12, y: 0.66, ax: 0.12, ay: 0.12, px: 43, py: 26, r: 0.53 },
  { x: 0.52, y: 0.5, ax: 0.22, ay: 0.14, px: 34, py: 47, r: 0.45 },
  { x: 0.8, y: 0.88, ax: 0.14, ay: 0.08, px: 29, py: 38, r: 0.55 },
] as const

/** Degrees each orb's hue is turned from its region's, so a scene in one colour still glows in a few neighbouring ones. */
const FAN = [-14, 10, 20, -20, 0, 14]

interface Shown {
  orbs: Rgb[]
  ground: Rgb
}

const copy = (s: Shown): Shown => ({ orbs: s.orbs.map((c) => [...c] as Rgb), ground: [...s.ground] as Rgb })
const rgba = ([r, g, b]: Rgb, a: number) => `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${a})`

/** The colours last shown, so the column reopened on the same Video picks up where it was instead of starting over. */
let memory: { key: string; shown: Shown } | null = null

export class Glow {
  private g: CanvasRenderingContext2D | null
  private frames: FrameColors[] | null = null
  private duration = 1
  private target: Shown | null = null
  private shown: Shown | null
  private raf = 0
  private stopped = false
  private last = 0
  private retargetAt = 0
  private img: HTMLImageElement | null = null
  private cadence = new Cadence()
  private well: Rgb = WELL
  private edge = EDGE_PX / 720

  constructor(
    private canvas: HTMLCanvasElement,
    private key: string,
    private time: () => number,
  ) {
    canvas.width = W
    canvas.height = H
    this.g = canvas.getContext("2d")
    // read once: the column is laid out (and sized) before the backdrop's effect runs
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(canvas) : null
    this.well = parseHex(cs?.getPropertyValue("--well") ?? "")
    const cw = canvas.clientWidth
    this.edge = cw > 0 ? Math.min(1, EDGE_PX / cw) : EDGE_PX / 720
    this.shown = memory?.key === key ? copy(memory.shown) : null
    this.raf = requestAnimationFrame(this.tick)
  }

  /** Samples the strip (else, or when it fails, the poster) once; until then nothing is drawn and the ground shows. */
  follow(strip: StripDto | null, stripSrc: string | null, posterSrc: string | null, durationS: number | null) {
    const poster = () => posterSrc && this.load(posterSrc, (img) => [frameColors(samplePixels(img))], 1)
    if (strip && stripSrc && durationS && strip.frames >= 2) {
      this.load(
        stripSrc,
        (img) => {
          const c = document.createElement("canvas")
          c.width = strip.columns * SAMPLE_N
          c.height = strip.rows * SAMPLE_N
          const g = c.getContext("2d")!
          g.imageSmoothingQuality = "high"
          g.drawImage(img, 0, 0, c.width, c.height)
          return stripColors(g.getImageData(0, 0, c.width, c.height).data, strip.columns, strip.frames)
        },
        durationS,
        poster,
      )
    } else poster()
  }

  private load(src: string, sample: (img: HTMLImageElement) => FrameColors[], durationS: number, fallback?: () => void) {
    const img = (this.img = new Image())
    img.crossOrigin = "anonymous"
    img.onload = () => {
      try {
        this.frames = sample(img)
        this.duration = durationS
        this.retargetAt = 0
      } catch {
        fallback?.() // a tainted canvas (no CORS)
      }
    }
    img.onerror = () => fallback?.()
    img.src = src
  }

  private tick = (now: number) => {
    this.raf = requestAnimationFrame(this.tick)
    if (!this.cadence.due(now)) return
    const dt = this.last ? Math.min(0.25, (now - this.last) / 1000) : 0
    this.last = now
    if (this.frames && now >= this.retargetAt) {
      const c = colorsAt(this.frames, this.time(), this.duration)
      this.target = { orbs: c.orbs.map((o, i) => orbColor(o, FAN[i])), ground: groundColor(c.mean) }
      this.retargetAt = now + RETARGET_MS
    }
    if (!this.target) return
    if (!this.shown) this.shown = copy(this.target)
    else {
      this.shown.orbs.forEach((c, i) => ease(c, this.target!.orbs[i]!, dt, TAU_S))
      ease(this.shown.ground, this.target.ground, dt, TAU_S)
    }
    memory = { key: this.key, shown: this.shown }
    this.draw(now / 1000)
  }

  private draw(s: number) {
    const g = this.g
    const shown = this.shown
    if (!g || !shown) return
    g.globalCompositeOperation = "source-over"
    g.fillStyle = rgba(shown.ground, 1)
    g.fillRect(0, 0, W, H)
    g.globalCompositeOperation = "screen"
    for (let i = 0; i < ORBS; i++) {
      const p = PATHS[i]!
      const x = (p.x + p.ax * Math.sin((2 * Math.PI * s) / p.px + i)) * W
      const y = (p.y + p.ay * Math.sin((2 * Math.PI * s) / p.py + i * 1.7)) * H
      const r = p.r * W * (1 + 0.12 * Math.sin((2 * Math.PI * s) / (19 + i * 3)))
      const c = shown.orbs[i]!
      const grad = g.createRadialGradient(x, y, 0, x, y, r)
      grad.addColorStop(0, rgba(c, 0.95))
      grad.addColorStop(0.4, rgba(c, 0.7))
      grad.addColorStop(0.75, rgba(c, 0.18))
      grad.addColorStop(1, rgba(c, 0))
      g.fillStyle = grad
      g.fillRect(0, 0, W, H)
    }
    drawShade(g, this.well, this.edge)
    this.canvas.classList.add("on")
  }

  /** Stops drawing and leaves the last frame on the canvas; no rAF is scheduled until resume(). */
  pause() {
    if (!this.raf) return
    cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  /** Carries on from the colours shown; `last` restarts so the easing does not jump over the pause. */
  resume() {
    if (this.raf || this.stopped) return
    this.last = 0
    this.raf = requestAnimationFrame(this.tick)
  }

  stop() {
    this.stopped = true
    cancelAnimationFrame(this.raf)
    if (this.img) this.img.onload = this.img.onerror = null
  }
}
