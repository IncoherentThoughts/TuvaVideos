// The Playback session (CONTEXT.md, docs/playback-architecture.md § Playback session): the sequencing that keeps a
// Video playing, shared by the web Player and the TV Player. Each Player creates one and renders from `subscribe`.
//
// #266 moved in the load token, attaching a Copy at a position (play/pause pending until its metadata), and the
// Keyframe index poll. Retry and failover (#268), the Live stream lifecycle (#269), Home Server Copies (#270) and
// Resume writes (#267) still live in the Players, which call `begin` / `attach` / `load` / `stop` / `show` for them.

import { clampTime } from "../playerMath"
import { KEYFRAME_POLL_MS, KEYFRAME_TRIES, realClock, type Clock, type PlaybackServer, type PlaybackSettings, type VideoPort } from "./ports"

/**
 * What the screen shows. `preparing`: a Fallback is being made (web, with progress); `busy`: the Copy needs a Live
 * stream the server cannot make right now (TV, asked again on each library poll; it was TV's `remux`). They are not
 * one phase: `preparing` moves on by itself, `busy` waits for the server.
 */
export type PlaybackPhase = "loading" | "preparing" | "ready" | "busy" | "unavailable" | "failed" | "homedown"

export interface PlaybackState {
  phase: PlaybackPhase
  /** The Copy loaded or being loaded; null before the first, and on TV after `stop()` or `release()`. */
  copyId: number | null
  /** The Copy last begun: what the Copy pickers mark. Kept through `stop()` and `release()`. */
  shownId: number | null
  /** The playing Copy's Keyframe index once it arrived, or a Live stream's segment starts; null: seeks are exact. */
  keyframes: number[] | null
}

/** Where the next metadata puts the playhead, and whether it then plays. `announce`: say "Resuming at" (TV). */
export interface Pending {
  at: number
  play: boolean
  announce: boolean
}

/** A Copy to attach. Without `src` the element is left alone (a Live stream asked for first, hls.js): `load` follows. */
export interface AttachTarget {
  copyId: number
  at: number
  play: boolean
  announce?: boolean
  src?: string
  /** `"poll"`: fetch the Keyframe index (and poll while indexing); an array: use it (a Live stream's segment starts). */
  keyframes?: "poll" | number[]
}

/**
 * The Player's duties when a Copy's metadata arrives, until the pieces they serve move in (#267, #268). `prime` runs
 * before the start position is applied (TV mutes, web sets volume, rate and aspect); `started` after the session is
 * `ready` and before `play()`; `playRefused` when `play()` is refused (autoplay).
 */
export interface PlaybackHooks {
  prime?(p: Pending): void
  started?(p: Pending): void
  playRefused?(): void
}

export interface PlaybackSessionOptions {
  element?: VideoPort | null
  server: PlaybackServer
  clock?: Clock
  settings: PlaybackSettings
  /** Transient messages (the OSD); the session says nothing yet in #266. */
  say?: (text: string, ms?: number) => void
  hooks?: PlaybackHooks
}

export class PlaybackSession {
  /** Reassigned by the Player on each render, so the hooks see its latest closures. */
  hooks: PlaybackHooks
  private el: VideoPort | null = null
  private readonly server: PlaybackServer
  private readonly clock: Clock
  private readonly settings: PlaybackSettings
  private readonly listeners = new Set<(s: PlaybackState) => void>()
  private s: PlaybackState = { phase: "loading", copyId: null, shownId: null, keyframes: null }
  private tok = 0
  private pend: Pending = { at: 0, play: true, announce: false }
  private isStarted = false
  private readonly onMeta = () => this.metadata()

  constructor(o: PlaybackSessionOptions) {
    this.server = o.server
    this.clock = o.clock ?? realClock
    this.settings = o.settings
    this.hooks = o.hooks ?? {}
    if (o.element) this.setElement(o.element)
  }

  // ---- reading ----
  get state(): PlaybackState {
    return this.s
  }
  get phase(): PlaybackPhase {
    return this.s.phase
  }
  get copyId(): number | null {
    return this.s.copyId
  }
  get keyframes(): number[] | null {
    return this.s.keyframes
  }
  /** Metadata loaded and the start position applied: only then may Resume be written. */
  get started(): boolean {
    return this.isStarted
  }
  get pending(): Pending {
    return this.pend
  }
  /** The load token: bumped by every load, `stop()` and `close()`. Async work started under an older one stops. */
  get token(): number {
    return this.tok
  }
  isCurrent(token: number): boolean {
    return token === this.tok
  }

  subscribe(listener: (s: PlaybackState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  // ---- the element ----
  /** The element to play in. The TV swaps it when the Web Audio chain spoiled the old one; a replaced element's events no longer count. */
  setElement(el: VideoPort | null) {
    if (el === this.el) return
    this.el?.removeEventListener("loadedmetadata", this.onMeta)
    this.el = el
    el?.addEventListener("loadedmetadata", this.onMeta)
  }

  // ---- loading ----
  /** A new load: bump the token, name the Copy, show `loading`. The web Player begins before it waits out a Fallback. */
  begin(copyId: number): number {
    const token = ++this.tok
    this.set({ phase: "loading", copyId, shownId: copyId })
    return token
  }

  /**
   * Attach a Copy at a position: play/pause waits for its metadata. Without `token` this begins a new load; with the
   * token from `begin` it goes on with that one (the phase is left as it is: a finished `preparing` stays up until the
   * metadata). Returns the token, or null when there is no element or the token is stale.
   */
  attach(t: AttachTarget, token?: number): number | null {
    if (!this.el) return null
    if (token != null && !this.isCurrent(token)) return null
    const tk = token ?? this.begin(t.copyId)
    this.pend = { at: t.at, play: t.play, announce: t.announce ?? false }
    this.isStarted = false
    this.set({ copyId: t.copyId, shownId: t.copyId, keyframes: null })
    this.load(tk, t)
    return tk
  }

  /** Give the attached Copy its source and Keyframe index; nothing when `token` is stale (a newer load took over). */
  load(token: number, t: { src?: string; keyframes?: "poll" | number[] }) {
    const el = this.el
    if (!el || !this.isCurrent(token)) return
    if (Array.isArray(t.keyframes)) this.set({ keyframes: t.keyframes })
    if (t.src != null) {
      el.src = t.src
      el.load()
    }
    const id = this.s.copyId
    if (t.keyframes === "poll" && id != null) void this.pollKeyframes(id, token)
  }

  /** Where the next metadata starts and whether it plays (a retry or a new element keeps the place). */
  setPending(p: Pending) {
    this.pend = p
  }

  /** Nothing plays any more (no Copy left, the Home Server down): pending loads stop and Resume may not be written. */
  stop() {
    this.tok++
    this.isStarted = false
    if (this.settings.releaseCopyOnStop) this.set({ copyId: null })
  }

  /** Let go of the Copy id without stopping (TV: a busy Live stream waits with no Copy playing). */
  release() {
    this.set({ copyId: null })
  }

  /** Show a phase the session does not drive yet (`preparing`, `busy`, `unavailable`, `failed`, `homedown`). */
  show(phase: PlaybackPhase) {
    this.set({ phase })
  }

  /** The Player is leaving: pending loads and polls stop, the element's events no longer count, nobody is told. */
  close() {
    this.tok++
    this.setElement(null)
    this.listeners.clear()
  }

  // ---- inside ----
  private set(p: Partial<PlaybackState>) {
    this.s = { ...this.s, ...p }
    for (const l of [...this.listeners]) l(this.s)
  }

  private metadata() {
    const el = this.el
    if (!el) return
    const p = this.pend
    this.hooks.prime?.(p)
    if (p.at > 0) el.currentTime = clampTime(p.at, el.duration)
    this.isStarted = true
    this.set({ phase: "ready" })
    this.hooks.started?.(p)
    if (p.play) el.play().catch(() => this.hooks.playRefused?.())
  }

  /** The Copy's Keyframe index (spec 4.1): a Copy being indexed is polled, one that cannot be is left exact. */
  private async pollKeyframes(id: number, token: number) {
    for (let tries = 0; tries < KEYFRAME_TRIES; tries++) {
      const st = await this.server.keyframes(id).catch(() => null)
      if (!this.isCurrent(token) || !st || st.state === "none") return
      if (st.state === "ready") {
        this.set({ keyframes: st.keyframes })
        return
      }
      await this.clock.sleep(KEYFRAME_POLL_MS)
    }
  }
}
