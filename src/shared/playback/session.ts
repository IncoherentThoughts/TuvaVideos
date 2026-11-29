// The Playback session (CONTEXT.md, docs/playback-architecture.md § Playback session): the sequencing that keeps a
// Video playing, shared by the web Player and the TV Player. Each Player creates one and renders from `subscribe`.
//
// In it: the load token, attaching a Copy at a position (play/pause pending until its metadata), the Keyframe index
// poll (#266), Resume writes (#267), and opening a Video, the retry policy and Copy failover (#268). The Live stream
// lifecycle (#269) and Home Server Copies (#270) still live in the Players: the `load` hook gives the element a file
// or a Live stream, and the `mediaError` hook takes the errors those own.

import { needsPrepare, readPrepare } from "../copies"
import { clampTime } from "../playerMath"
import { RESUME_INTERVAL_MS, ResumeClock, ResumeOwner, adoptResume, storedResume } from "../resume"
import type { CopyDto, VideoDto } from "../types"
import { KEYFRAME_POLL_MS, KEYFRAME_TRIES, plainCopyRules, realClock, type Clock, type CopyRules, type PlaybackServer, type PlaybackSettings, type Said, type VideoPort } from "./ports"
import { onPlayError, type PlayErrorAction } from "./retry"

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
  /** `preparing`: the Fallback's progress, 0..1, or null while unknown ("working…"). Cleared on each load. */
  preparing: number | null
  /** A network retry is under way ("Lost the Library Server · retrying…", TV-2); cleared at the metadata. */
  reconnecting: boolean
  /** The place kept while nothing plays ("Copy unavailable", "failed", "homedown", "busy"): where it plays on from. */
  hold: number
  /** "failed": the Copy that did not play (TV's codecs message); null otherwise. */
  failedCopy: CopyDto | null
}

export const initialPlaybackState = (): PlaybackState => ({ phase: "loading", copyId: null, shownId: null, keyframes: null, preparing: null, reconnecting: false, hold: 0, failedCopy: null })

/** What the `load` hook is given: give the element this Copy under `token`. */
export interface CopyLoad {
  copyId: number
  /** The Copy as the session's Video lists it; undefined when it is not there (web still loads it by id). */
  copy: CopyDto | undefined
  at: number
  play: boolean
  announce: boolean
  token: number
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
 * The Player's duties, until the pieces they serve move in (#269, #270, #271). At a Copy's metadata: `prime` runs
 * before the start position is applied (TV mutes, web sets volume, rate and aspect); `started` after the session is
 * `ready` and before `play()`; `playRefused` when `play()` is refused (autoplay). The rest are below.
 */
export interface PlaybackHooks {
  prime?(p: Pending): void
  started?(p: Pending): void
  playRefused?(): void
  /**
   * A Copy is starting (the load has begun, before any Fallback wait): the Player's per-load duties (web: Resume
   * allowed or not for the Playlist, the picked quality kept or back to Original). Return true when the Copy will
   * play as a Live stream: then no Fallback is waited for.
   */
  starting?(copyId: number, copy: CopyDto | undefined): boolean | void
  /**
   * Give the element the Copy under `l.token`: a file through `attach({ ..., src, keyframes: "poll" }, token)`, or a
   * Live stream (the Player's until #269). Every load the session starts ends here.
   */
  load?(l: CopyLoad): void
  /** No Copy is left: the Player's duties before the element is emptied (web lets go of hls.js; both show paused). */
  emptied?(): void
  /**
   * An element error the Player takes itself, before the session asks why (web: a Live stream's, #269, and a Home
   * Server Copy's while the Home Server is away, #270). True: handled, the session does nothing more.
   */
  mediaError?(copyId: number, at: number, play: boolean): boolean | Promise<boolean>
  /** The session refreshed the Video after an error (TV): the Player shows the fresh one. */
  refreshed?(video: VideoDto): void
}

/** What the session needs of the Player to write Resume: which Video, how long it is, where to read when the element has no position yet. */
export interface ResumeSource {
  videoId: string
  /** The playing Copy's duration (the finished-within-30 s rule); null: unknown, never finished. */
  duration(): number | null
  /** The last position the Player saw, used while the element has no metadata (`readyState` 0). */
  fallbackPosition(): number
}

export interface PlaybackSessionOptions {
  element?: VideoPort | null
  server: PlaybackServer
  clock?: Clock
  settings: PlaybackSettings
  /** Which Copies the play may use and what a switch says (one per side); without: the Video's own order. */
  copies?: CopyRules
  /** Transient messages (the OSD): a Copy switch, a Copy back. Reassignable like `hooks`. */
  say?: (text: string, ms?: number) => void
  hooks?: PlaybackHooks
  /** Reassigned by the Player on each render like `hooks`; Resume writes are skipped until it is set. */
  resume?: ResumeSource
  /** The Resume position the Player was opened with (what `followResume` compares against). */
  knownResume?: number | null
}

export class PlaybackSession {
  /** Reassigned by the Player on each render, so the hooks see its latest closures. */
  hooks: PlaybackHooks
  resume: ResumeSource | null
  /** Reassigned by the Player like `hooks`. */
  say: (text: string, ms?: number) => void
  /**
   * The Video as the Player last saw it, where Copies are looked up and failed over to. The Player reassigns it on
   * each render; `open`, `copiesChanged` and the TV's refresh after an error set it too.
   */
  video: VideoDto | null = null
  private el: VideoPort | null = null
  private readonly server: PlaybackServer
  private readonly clock: Clock
  private readonly settings: PlaybackSettings
  private readonly rules: CopyRules
  private readonly listeners = new Set<(s: PlaybackState) => void>()
  private s: PlaybackState = initialPlaybackState()
  private tok = 0
  private closed = false
  private play0 = true
  private readonly failedIds = new Set<number>()
  private readonly decodeRetried = new Set<number>() // the Copies whose one decode retry is spent (TV)
  private readonly hiccups = new Map<number, number>() // 503 retries per Copy (web), for the Player's life
  private netTries = 0 // network retries in a row with the server answering; reset at the metadata
  private outageTries = 0 // retries while the server did not answer; reset with netTries
  private pend: Pending = { at: 0, play: true, announce: false }
  private isStarted = false
  private readonly resumeClock = new ResumeClock(RESUME_INTERVAL_MS)
  private readonly owner = new ResumeOwner()
  private resumeOn = true
  private known: number | null
  private wroteAt = Number.NEGATIVE_INFINITY
  private readonly onMeta = () => this.metadata()
  private readonly onError = () => void this.mediaError()

  constructor(o: PlaybackSessionOptions) {
    this.server = o.server
    this.clock = o.clock ?? realClock
    this.settings = o.settings
    this.rules = o.copies ?? plainCopyRules
    this.say = o.say ?? (() => {})
    this.hooks = o.hooks ?? {}
    this.resume = o.resume ?? null
    this.known = o.knownResume ?? null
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
  /** Whether the last load played (where a Copy coming back, or Retry, plays on from `hold`). */
  get wasPlaying(): boolean {
    return this.play0
  }
  /** The Copies marked failed in this play (skipped by failover until picked again). */
  get failed(): ReadonlySet<number> {
    return this.failedIds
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
    this.el?.removeEventListener("error", this.onError)
    this.el = el
    el?.addEventListener("loadedmetadata", this.onMeta)
    el?.addEventListener("error", this.onError)
  }

  // ---- opening a Video, picking a Copy ----
  /**
   * Play the Video's Preferred Copy. `start` says where for the Copy picked (its duration may matter), or, given
   * null, the place kept when no Copy can play ("Copy unavailable").
   */
  open(video: VideoDto, start: (copy: CopyDto | null) => { at: number; announce?: boolean }, play = true) {
    this.video = video
    const c = this.rules.best(video, new Set())
    if (!c) return this.set({ hold: start(null).at, phase: "unavailable" })
    const { at, announce } = start(c)
    void this.openCopy(c.id, at, play, { announce })
  }

  /** The user picked a Copy: it plays from the same place, a failed one gets another chance; never remembered. */
  pickCopy(copyId: number) {
    const el = this.el
    const pos = el && el.readyState > 0 ? el.currentTime : (this.resume?.fallbackPosition() ?? 0)
    this.writeResume()
    this.failedIds.delete(copyId)
    this.tell(this.rules.picked(this.find(copyId)))
    void this.openCopy(copyId, pos, el ? !el.paused : true)
  }

  /**
   * Start Copy `copyId` at `at`: a new load, a Fallback waited out first when it needs one (web, `preparing`), then the
   * `load` hook. `prepare`: wait for the Fallback even when the Copy's info says none is needed (a 503 said so).
   */
  async openCopy(copyId: number, at: number, play: boolean, o: { announce?: boolean; prepare?: boolean } = {}) {
    const token = this.begin(copyId)
    this.play0 = play
    this.set({ preparing: null })
    const copy = this.find(copyId)
    const live = this.hooks.starting?.(copyId, copy) === true
    if (this.settings.prepareFallbacks && !live && (o.prepare || (copy && needsPrepare(copy)))) {
      const ok = await this.prepare(copyId, token)
      if (!this.isCurrent(token)) return
      if (!ok) return this.lose(copyId, true, at, play)
    }
    this.hooks.load?.({ copyId, copy, at, play, announce: o.announce ?? false, token })
  }

  /**
   * The playing Copy is gone (Root unmounted) or broken: the next Copy at the same place and play state, else "Copy
   * unavailable" (`markFailed`: "failed", and failover skips it from now on). `at`/`play`: as known by the caller.
   */
  lose(copyId: number, markFailed: boolean, at?: number, play?: boolean) {
    const el = this.el
    const pos = at ?? (el && el.readyState > 0 ? el.currentTime : (this.resume?.fallbackPosition() ?? 0))
    const wasPlaying = play ?? (el ? !el.paused : this.play0)
    if (markFailed) this.failedIds.add(copyId)
    this.writeResume() // before stop(): a write needs `started`
    const n = this.video ? this.rules.next(this.video, copyId, this.failedIds) : null
    if (n) {
      this.tell(this.rules.switching(n))
      void this.openCopy(n.id, pos, wasPlaying)
      return
    }
    // none left: keep the place, show the overlay
    this.stop()
    this.keep(pos, wasPlaying)
    this.hooks.emptied?.()
    if (el) {
      el.pause()
      el.removeAttribute("src")
      el.load()
    }
    this.set({ phase: markFailed ? "failed" : "unavailable", failedCopy: markFailed ? (this.find(copyId) ?? null) : null })
  }

  /**
   * The library moved (the Player's poll brought a new Video): a Copy back after "Copy unavailable" plays again from
   * the kept place (`play`: whether it plays; web: as it last did), and a playing Copy no longer Available fails over.
   */
  copiesChanged(video: VideoDto, play = this.play0) {
    if (this.closed) return
    this.video = video
    const phase = this.s.phase
    if (phase === "unavailable" || phase === "failed") {
      const b = this.rules.best(video, this.failedIds)
      if (b) {
        this.tell(this.rules.back(b))
        void this.openCopy(b.id, this.s.hold, play)
      }
      return
    }
    if (this.settings.loseOnlyWhenReady && phase !== "ready") return
    const id = this.s.copyId
    const cur = id != null ? this.rules.copies(video).find((c) => c.id === id) : undefined
    if (cur && (!cur.available || cur.missing)) this.lose(cur.id, false)
  }

  /** Keep a place while nothing plays (web "homedown", TV "busy"): where `copiesChanged` and Retry play on from. */
  keep(at: number, play: boolean) {
    this.play0 = play
    this.set({ hold: at })
  }

  // ---- loading ----
  /** A new load: bump the token, name the Copy, show `loading` (`openCopy` begins before it waits out a Fallback). */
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

  /** Show a phase the session does not drive yet: `busy` (the TV's Live stream, #269) and `homedown` (web, #270). */
  show(phase: PlaybackPhase) {
    this.set({ phase })
  }

  // ---- Resume (spec 4.3) ----
  /**
   * Whether Resume may be written at all: false inside a Playlist (spec 4.8). The Player tells the session; Playlist
   * control stays in the Player. Set by it on each load and when a Playlist starts or ends under a playing Video.
   */
  allowResume(on: boolean) {
    this.resumeOn = on
  }

  /** This player played, or its user seeked: what it shows is its own position again (TV-8). */
  produced() {
    this.owner.produced()
  }

  /** The Resume position as last read from the server (the Player's first read, or a fresher one). */
  setKnown(resumeS: number | null) {
    this.known = resumeS
  }

  /**
   * Write the Resume position now (an event: pause, seek, Copy switch, leave). Nothing before `started`, while
   * Resume is not allowed, or while the position on screen is another player's (adopted). `leaving`: the write must
   * survive the page going away. Restarts the 5 s clock.
   */
  writeResume(leaving = false) {
    const src = this.resume
    if (!src || !this.isStarted || !this.resumeOn || !this.owner.mayWrite) return
    const el = this.el
    const pos = el && el.readyState > 0 ? el.currentTime : src.fallbackPosition()
    const now = this.clock.now()
    const resumeS = storedResume(pos, src.duration())
    this.resumeClock.wrote(now)
    this.known = resumeS
    this.wroteAt = now
    const id = this.s.copyId
    const copyId = id != null && id < 0 && !this.settings.resumeNamesHomeCopy ? null : id
    this.server.saveResume({ videoId: src.videoId, resumeS, copyId }, leaving)
  }

  /** Call on the Player's tick: every 5 s while playing, one periodic write. */
  tickResume() {
    const el = this.el
    if (!el || !this.isStarted || el.paused) return
    if (this.resumeClock.tick(this.clock.now(), true)) this.writeResume()
  }

  /** Playback paused or ended: the next play starts a fresh 5 s interval. */
  restartResumeClock() {
    this.resumeClock.stopped()
  }

  /**
   * The server's Resume position, as read: where to move to when another player moved it while this one sat paused,
   * else null (audit TV-8). The Player seeks there without it counting as its user's seek; the session then stops
   * writing until this player plays or is seeked again.
   */
  followResume(stored: number | null): number | null {
    const el = this.el
    if (!el || !this.isStarted || !this.resumeOn) return null
    const to = adoptResume({ stored, known: this.known, paused: el.paused, now: this.clock.now(), wroteAt: this.wroteAt })
    if (to == null) return null
    this.known = to
    this.owner.adopted()
    return to
  }

  /** The Player is leaving: write the Resume position so it survives, then close. */
  leave() {
    this.writeResume(true)
    this.close()
  }

  /** The Player is leaving: pending loads and polls stop, the element's events no longer count, nobody is told. */
  close() {
    this.tok++
    this.closed = true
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
    this.netTries = 0 // a load reached its metadata: the network retries start over (TV-2)
    this.outageTries = 0
    this.set({ phase: "ready", reconnecting: false })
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

  private find(copyId: number): CopyDto | undefined {
    return this.video ? this.rules.copies(this.video).find((c) => c.id === copyId) : undefined
  }

  private tell(s: Said) {
    this.say(s.text, s.ms)
  }

  /** Wait out the Copy's Fallback (spec 3.4): `preparing` with its progress while the server makes it. */
  private async prepare(copyId: number, token: number): Promise<boolean> {
    if (!this.server.prepare) return false
    const res = await this.server.prepare(copyId, {
      sleep: (ms) => this.clock.sleep(ms),
      cancelled: () => !this.isCurrent(token),
      onProgress: (p) => this.set({ phase: "preparing", preparing: p }),
    })
    return res === "ready"
  }

  /**
   * The element failed: ask why (the side's probe), then retry, prepare or lose as the retry policy says
   * (src/shared/playback/retry.ts). Answers that come back after a newer load, `stop()` or `close()` are dropped.
   */
  private async mediaError() {
    const el = this.el
    const id = this.s.copyId
    if (id == null || !el || !el.getAttribute("src")) return
    const token = this.tok
    const code = el.error?.code ?? null
    const pos = this.isStarted ? el.currentTime : this.pend.at
    const play = this.isStarted ? !el.paused : this.pend.play
    if (this.hooks.mediaError && (await this.hooks.mediaError(id, pos, play))) return
    if (!this.isCurrent(token)) return
    const p = this.settings.retry
    const counts = { decodeRetried: this.decodeRetried.has(id), netTries: this.netTries, outageTries: this.outageTries, hiccupTries: this.hiccups.get(id) ?? 0 }
    let act: PlayErrorAction
    let cur: CopyDto | undefined
    if (p.probe === "file") {
      const status = (await this.server.fileStatus?.(id).catch(() => null)) ?? null
      if (!this.isCurrent(token)) return
      let fallbackReady: boolean | undefined
      if (status === 503) {
        const info = (await this.server.copyInfo?.(id).catch(() => null)) ?? null
        if (!this.isCurrent(token)) return
        fallbackReady = !(info && info.playback !== "native" && readPrepare(info.fallback).kind !== "ready")
      }
      act = onPlayError({ serverAnswered: status != null, code, intact: true, fileStatus: status ?? undefined, fallbackReady, ...counts }, p)
    } else {
      const videoId = this.resume?.videoId ?? this.video?.id
      const fresh = videoId != null ? ((await this.server.video?.(videoId).catch(() => null)) ?? null) : null
      if (!this.isCurrent(token)) return
      if (fresh) {
        this.video = fresh
        this.hooks.refreshed?.(fresh)
      }
      cur = this.find(id)
      const intact = !!cur && cur.available && !cur.missing
      act = onPlayError({ serverAnswered: !!fresh, code, intact, ...counts }, p)
    }
    if (act.t === "lose") {
      this.set({ reconnecting: false })
      return this.lose(id, act.failed, pos, play)
    }
    if (act.t === "prepare") return void this.openCopy(id, pos, play, { prepare: true })
    if (act.kind === "outage") this.outageTries++
    else if (act.kind === "net") this.netTries++
    else if (act.kind === "decode") this.decodeRetried.add(id)
    else this.hiccups.set(id, counts.hiccupTries + 1)
    if (act.kind === "outage" || act.kind === "net") this.set({ reconnecting: true })
    this.setPending({ at: pos, play, announce: false })
    await this.clock.sleep(act.ms)
    if (!this.isCurrent(token)) return
    if (p.probe === "video" && !cur) return // the Copy is not in the Video as last known: nothing to load again
    void this.openCopy(id, pos, play)
  }
}
