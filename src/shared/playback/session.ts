// The Playback session (CONTEXT.md, docs/playback-architecture.md § Playback session): the sequencing that keeps a
// Video playing, shared by the web Player and the TV Player. Each Player creates one and renders from `subscribe`.
//
// In it: the load token, attaching a Copy at a position (play/pause pending until its metadata), the Keyframe index
// poll (#266), Resume writes (#267), opening a Video, the retry policy and Copy failover (#268), and the Live stream
// lifecycle (#269): starting one, the quality pick, a busy server, a failed stream falling back to Original, and
// dropping it, and Home Server Copies (#270, web only): the Home Server dropping mid-play, the hold, Retry and the 30 s
// health check. The element side of a Live stream (hls.js, native HLS) is a `LiveElement` the Player supplies.

import { homeDropAction, needsPrepare, readPrepare } from "../copies"
import { busyMessage, keepQuality, liveSegmentStarts, qualityLabel, type LiveQuality } from "../liveQuality"
import { clampTime } from "../playerMath"
import { RESUME_INTERVAL_MS, ResumeClock, ResumeOwner, adoptResume, storedResume } from "../resume"
import type { CopyDto, VideoDto } from "../types"
import { LIVE_MESSAGE_MS, KEYFRAME_POLL_MS, KEYFRAME_TRIES, plainCopyRules, realClock, type Clock, type CopyRules, type LiveAnswer, type LiveElement, type PlaybackServer, type HomeReach, type PlaybackSettings, type VideoPort } from "./ports"
import { backMessage, pickedMessage, switchingMessage, type Said } from "./copyMessages"
import { onPlayError, type PlayErrorAction } from "./retry"

/**
 * What the screen shows. `preparing`: a Fallback is being made (web, with progress); `busy`: the Copy needs a Live
 * stream the server cannot make right now (TV, asked again once per library poll; it was TV's `remux`). They are not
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
  /** The Live quality of this play: Original on every play, never remembered (home-server-spec 7.1). Below it: a Live stream. */
  quality: LiveQuality
  /** `busy`: who holds the server's Live streams, worded ("The server is busy streaming to …"); null otherwise. */
  busy: string | null
  /** The Home Server's name as it last answered a check; null until it has (web "Home Server unreachable"). */
  homeName: string | null
  /** Retry on "homedown" is asking the Home Server (the button reads "Trying…"). */
  retrying: boolean
}

export const initialPlaybackState = (): PlaybackState => ({ phase: "loading", copyId: null, shownId: null, keyframes: null, preparing: null, reconnecting: false, hold: 0, failedCopy: null, quality: "orig", busy: null, homeName: null, retrying: false })

/** What the `load` hook is given: give the element this Copy under `token`. */
export interface CopyLoad {
  copyId: number
  /** The Copy as the session's Video lists it; undefined when it is not there (web still loads it by id). */
  copy: CopyDto | undefined
  at: number
  play: boolean
  announce: boolean
  token: number
  /** The Copy plays as a Live stream: the session starts it itself after this hook; the hook gives no file. */
  live: boolean
  /** The Copy's file as the server routes it (`PlaybackServer.fileUrl`: a Home Server Copy's is under `/home/…`); undefined without one. */
  src?: string
}

/** Where the next metadata puts the playhead, and whether it then plays. `announce`: say "Resuming at" (TV). */
export interface Pending {
  at: number
  play: boolean
  announce: boolean
}

/** A Copy to attach. Without `src` the element is left alone (a Live stream: the `LiveElement` gives it its source). */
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
   * Every load the session starts ends here, under `l.token`: the Player's per-load duties (the seek throttle) and,
   * unless `l.live`, giving the element the Copy's file through `attach({ ..., src, keyframes: "poll" }, token)`. A
   * Live stream is started by the session itself afterwards.
   */
  load?(l: CopyLoad): void
  /** No Copy is left: the Player's duties before the element is emptied (both show paused). */
  emptied?(): void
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
  /** The element side of a Live stream (hls.js, native HLS); without one a Live stream cannot start and the Copy plays at Original. */
  live?: LiveElement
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
  private readonly liveEl: LiveElement | null
  private readonly listeners = new Set<(s: PlaybackState) => void>()
  private s: PlaybackState = initialPlaybackState()
  private tok = 0
  private closed = false
  private play0 = true
  private readonly failedIds = new Set<number>()
  private readonly decodeRetried = new Set<number>() // the Copies whose one decode retry is spent, for the session's life
  private readonly hiccups = new Map<number, number>() // 503 retries in a row per Copy (web); cleared at the metadata, like the two below (#281)
  private netTries = 0 // network retries in a row with the server answering; reset at the metadata
  private outageTries = 0 // retries while the server did not answer; reset with netTries
  /**
   * Whether the play is playing, as the user or the session last made it ("play"/"pause" events), not as the element
   * says at an error: Chrome marks it paused before a fatal error fires (#281), and the next Copy would load paused.
   */
  private plays = false
  private pend: Pending = { at: 0, play: true, announce: false }
  private held = false
  private isStarted = false
  private polled: VideoDto | null = null // the Video `open` or `copiesChanged` last saw
  private readonly resumeClock = new ResumeClock(RESUME_INTERVAL_MS)
  private readonly owner = new ResumeOwner()
  private resumeOn = true
  private healthKey = "" // what the running health check was started for
  private healthGen = 0
  private known: number | null
  private wroteAt = Number.NEGATIVE_INFINITY
  private readonly onMeta = () => this.metadata()
  private readonly onError = () => void this.mediaError()
  private readonly onPlay = () => {
    this.plays = true
    this.held = false
  }
  // a "pause" an engine fires with its error already set is the error's, not the user's
  private readonly onPause = () => void (this.el?.error ? null : (this.plays = false))

  constructor(o: PlaybackSessionOptions) {
    this.server = o.server
    this.clock = o.clock ?? realClock
    this.settings = o.settings
    this.rules = o.copies ?? plainCopyRules
    this.liveEl = o.live ?? null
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
  /** The Copies marked failed in this play (skipped by failover until picked again). */
  get failed(): ReadonlySet<number> {
    return this.failedIds
  }
  private isCurrent(token: number): boolean {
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
    this.el?.removeEventListener("play", this.onPlay)
    this.el?.removeEventListener("pause", this.onPause)
    this.el = el
    this.plays = !!el && !el.paused
    el?.addEventListener("loadedmetadata", this.onMeta)
    el?.addEventListener("error", this.onError)
    el?.addEventListener("play", this.onPlay)
    el?.addEventListener("pause", this.onPause)
  }

  // ---- opening a Video, picking a Copy ----
  /**
   * Play the Video's Preferred Copy. `start` says where for the Copy picked (its duration may matter), or, given
   * null, the place kept when no Copy can play ("Copy unavailable").
   */
  open(video: VideoDto, start: (copy: CopyDto | null) => { at: number; announce?: boolean }, play = true) {
    this.video = video
    this.polled = video
    this.held = false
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
    this.tell(pickedMessage(this.find(copyId)))
    void this.openCopy(copyId, pos, el ? this.plays : true)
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
    // another Copy keeps the picked quality when it offers it, else plays at Original (home-server-spec 7.1)
    if (copy) this.set({ quality: keepQuality(this.s.quality, copy.width, copy.height) })
    const live = this.isLive(copy, this.s.quality) // a Live stream is made from the file itself: no Fallback to wait for
    if (this.settings.prepareFallbacks && !live && (o.prepare || (copy && needsPrepare(copy)))) {
      const ok = await this.prepare(copyId, token)
      if (!this.isCurrent(token)) return
      if (!ok) return this.lose(copyId, true, at, play)
    }
    this.liveEl?.stop() // an earlier Live stream is let go before the element gets another source
    const l: CopyLoad = { copyId, copy, at, play, announce: o.announce ?? false, token, live, src: this.server.fileUrl?.(copyId) }
    this.hooks.load?.(l)
    if (live) this.startLive(l, this.s.quality)
  }

  /**
   * The Live quality pick (home-server-spec 7.1), for this play only and never remembered: the same Copy at the same
   * place and play state. A Live stream is asked for first (when this pick or the Copy needs one), so a busy server is
   * said and the play goes on as it was; a refused one is said with the server's reason.
   */
  async pickQuality(q: LiveQuality) {
    const el = this.el
    const id = this.s.copyId
    if (id == null || !el || q === this.s.quality) return
    const o = this.settings.live
    if (this.isLive(this.find(id), q)) {
      const ans = await this.server.live?.(id, q).catch((): LiveAnswer => ({ status: "ok" }))
      if (this.s.copyId !== id || this.closed) return
      if (ans?.status === "busy") return this.say(busyMessage(ans.holders, o.serverName(id)), LIVE_MESSAGE_MS)
      if (ans?.status === "refused") return this.say(`${qualityLabel(q)} is not available: ${ans.reason}`, 3000)
    }
    // not started yet: where that load was going to play, as `lose` does
    const pos = el.readyState > 0 ? el.currentTime : this.isStarted ? (this.resume?.fallbackPosition() ?? 0) : this.pend.at
    const play = this.isStarted ? this.plays : this.pend.play
    this.writeResume()
    this.set({ quality: q })
    this.say(`Quality: ${qualityLabel(q)}`)
    void this.openCopy(id, pos, play)
  }

  /**
   * The playing Copy is gone (Root unmounted) or broken: the next Copy at the same place and play state, else "Copy
   * unavailable" (`markFailed`: "failed", and failover skips it from now on). `at`/`play`: as known by the caller.
   */
  private lose(copyId: number, markFailed: boolean, at?: number, play?: boolean) {
    const el = this.el
    // not started yet (lost while loading, #281): where and how that load was going to play
    const pos = at ?? (el && el.readyState > 0 ? el.currentTime : this.isStarted ? (this.resume?.fallbackPosition() ?? 0) : this.pend.at)
    const wasPlaying = play ?? (el && this.isStarted ? this.plays : this.play0)
    if (markFailed) this.failedIds.add(copyId)
    this.writeResume() // before stop(): a write needs `started`
    const n = this.video ? this.rules.next(this.video, copyId, this.failedIds) : null
    if (n) {
      this.tell(switchingMessage(n))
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
    const fresh = video !== this.polled // a Video the library just brought, not the Player's effect re-running for a phase change
    this.polled = video
    const phase = this.s.phase
    if (phase === "busy") {
      // the server was too busy for a Copy that needs the Live stream: asked again once per library poll (#282), said nothing
      const b = fresh ? this.rules.best(video, this.failedIds) : null
      if (b) void this.openCopy(b.id, this.s.hold, play)
      return
    }
    if (phase === "unavailable" || phase === "failed") {
      const b = this.rules.best(video, this.failedIds)
      if (b) {
        this.tell(backMessage(b))
        void this.openCopy(b.id, this.s.hold, play)
      }
      return
    }
    // in any other phase, loading and preparing too (#281: the TV used to wait for "ready")
    const id = this.s.copyId
    const cur = id != null ? this.rules.copies(video).find((c) => c.id === id) : undefined
    if (cur && (!cur.available || cur.missing)) this.lose(cur.id, false)
  }

  /** A failed Live stream plays on at Original, unless the Copy plays only as a Live stream (TV: not as-is): that is the retry policy's. */
  private canFallBack(copyId: number): boolean {
    const copy = this.find(copyId)
    return !(copy && this.rules.needsLive?.(copy))
  }

  /** A Live stream is needed: a quality below Original, or a Copy that plays only as one (`CopyRules.needsLive`). */
  private isLive(copy: CopyDto | undefined, q: LiveQuality): boolean {
    return q !== "orig" || (!!copy && !!this.rules.needsLive?.(copy))
  }

  /** Keep a place while nothing plays (web "homedown", TV "busy"): where `copiesChanged` and Retry play on from. */
  private keep(at: number, play: boolean) {
    this.play0 = play
    this.set({ hold: at })
  }

  // ---- loading ----
  /** A new load: bump the token, name the Copy, show `loading` (`openCopy` begins before it waits out a Fallback). */
  private begin(copyId: number): number {
    const token = ++this.tok
    this.set({ phase: "loading", copyId, shownId: copyId, busy: null })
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
    this.pend = { at: t.at, play: t.play && !this.held, announce: t.announce ?? false }
    this.isStarted = false
    this.set({ copyId: t.copyId, shownId: t.copyId, keyframes: null })
    this.load(tk, t)
    return tk
  }

  /** Give the attached Copy its source and Keyframe index; nothing when `token` is stale (a newer load took over). */
  private load(token: number, t: { src?: string; keyframes?: "poll" | number[] }) {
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

  /** Pause and stay paused: a load still on its way does not start playing. The next play or `open` ends it. */
  hold() {
    this.held = true
    this.play0 = false
    this.pend.play = false
    this.el?.pause()
  }

  /** Where the next metadata starts and whether it plays (a retry or a new element keeps the place). */
  setPending(p: Pending) {
    this.pend = p
  }

  /** Nothing plays any more (no Copy left, the Home Server down): pending loads stop and Resume may not be written. */
  private stop() {
    this.tok++
    this.isStarted = false
    this.liveEl?.stop()
    if (this.settings.releaseCopyOnStop) this.set({ copyId: null })
  }

  /** Let go of the Copy id without stopping (TV: a busy Live stream waits with no Copy playing). */
  private release() {
    this.set({ copyId: null })
  }

  /** Show a phase the session does not drive: the Player's own ("unavailable" and "homedown" are the session's). */
  show(phase: PlaybackPhase) {
    this.set({ phase })
  }

  // ---- Home Server Copies (#270, `settings.home`: web) ----
  /**
   * Retry on "Home Server unreachable": ask again (`retrying` meanwhile), and when it answers load the same Copy at the
   * kept place, playing as it was. Still away: said, and the overlay stays. A Retry that comes back after the Copy or
   * the phase moved on does nothing.
   */
  async retryHome() {
    const id = this.s.copyId
    if (!this.settings.home || id == null || this.s.retrying) return
    this.set({ retrying: true })
    const st = await this.reach()
    this.set({ retrying: false })
    if (this.closed || this.s.copyId !== id || this.s.phase !== "homedown") return
    if (!st?.connected) return this.say("Home Server unreachable", 2200)
    void this.openCopy(id, this.s.hold, this.play0)
  }

  /** Ask the Home Server now; a machine that cannot even ask counts as not answering. */
  private async reach(): Promise<HomeReach | null> {
    return (await this.server.home?.().catch(() => null)) ?? null
  }

  /**
   * A Home Server Copy stopped (home-server-spec 9): ask the Home Server now. True: handled, nothing more to do (the
   * Copy changed meanwhile, the Home Server is away and there is a Copy on this Mac to fail over to, or the play is held
   * on "homedown"). False: the Home Server answers, so the Copy itself is broken and the usual retry and failover go on.
   * Not a Home Server Copy (or `settings.home` off): false at once.
   */
  private async homeDropped(copyId: number, pos: number, play: boolean): Promise<boolean> {
    if (!this.settings.home || copyId >= 0) return false
    const st = await this.reach()
    if (st?.server) this.set({ homeName: st.server })
    if (this.closed || this.s.copyId !== copyId) return true
    if (st?.connected) return false
    this.homeAway(copyId, pos, play)
    return true
  }

  /** The Home Server does not answer under Copy `copyId`: a usable Copy on this Mac takes over, else the play is held. */
  private homeAway(copyId: number, pos: number, play: boolean) {
    const ranked = this.video ? this.rules.copies(this.video) : []
    if (homeDropAction(ranked, copyId, this.failedIds, false) === "failover") this.lose(copyId, false, pos, play)
    else this.holdHomeDown(pos, play)
  }

  /**
   * Pause on "Home Server unreachable" with the place kept and no failover. The Resume write goes to the outbox while the
   * Home Server is away (home-server-spec 6.1); the element is emptied; Retry reloads this Copy (`releaseCopyOnStop`
   * false keeps its id).
   */
  private holdHomeDown(pos: number, play: boolean) {
    const el = this.el
    this.writeResume()
    this.stop()
    this.keep(pos, play)
    this.hooks.emptied?.()
    if (el) {
      el.pause()
      el.removeAttribute("src")
      el.load()
    }
    this.set({ phase: "homedown" })
  }

  /**
   * The health check (home-server-spec 9): while a Home Server Copy plays, ask the Home Server every `checkMs`. It runs
   * while the shown Copy is a Home Server Copy and the phase is not "homedown"; it starts over when either changes, and
   * does not start on "unavailable" or "failed".
   */
  private syncHealth() {
    const h = this.settings.home
    const id = this.s.shownId
    const on = !!h && !this.closed && id != null && id < 0 && this.s.phase !== "homedown"
    const key = on ? `${id}` : ""
    if (key === this.healthKey) return
    this.healthKey = key
    const gen = ++this.healthGen
    if (!on || this.s.phase === "unavailable" || this.s.phase === "failed") return
    void this.healthLoop(gen, id!, h!.checkMs)
  }

  private async healthLoop(gen: number, copyId: number, ms: number) {
    for (;;) {
      await this.clock.sleep(ms)
      if (gen !== this.healthGen) return
      const st = await this.server.home?.().catch(() => undefined)
      if (st === undefined || gen !== this.healthGen) continue // this machine's server did not answer: ask again next time
      if (st?.server) this.set({ homeName: st.server })
      const el = this.el
      if (st?.connected || this.s.copyId !== copyId || this.s.phase === "homedown" || !el) continue
      const pos = el.readyState > 0 ? el.currentTime : (this.resume?.fallbackPosition() ?? 0)
      this.homeAway(copyId, pos, this.plays)
      if (gen !== this.healthGen) return
    }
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
    this.healthGen++
    this.liveEl?.stop()
    this.setElement(null)
    this.listeners.clear()
  }

  // ---- inside ----
  private set(p: Partial<PlaybackState>) {
    this.s = { ...this.s, ...p }
    this.syncHealth()
    for (const l of [...this.listeners]) l(this.s)
  }

  private metadata() {
    const el = this.el
    if (!el) return
    const p = this.pend
    this.hooks.prime?.(p)
    if (p.at > 0) el.currentTime = clampTime(p.at, el.duration)
    this.isStarted = true
    this.netTries = 0 // a load reached its metadata: the retries in a row start over (TV-2; web's 503 too, #281)
    this.outageTries = 0
    this.hiccups.clear()
    this.set({ phase: "ready", reconnecting: false })
    this.hooks.started?.(p)
    if (p.play)
      el.play().catch(() => {
        this.plays = false
        this.hooks.playRefused?.()
      })
    else this.plays = false
  }

  /**
   * Give the element the Live stream (`l.live`, after the Player's `load` hook): the playlist is asked for first, so a
   * busy server is said, not a broken Copy (both Players, #282). A Live stream's segment starts stand in
   * for the Keyframe index: no poll.
   */
  private startLive(l: CopyLoad, q: LiveQuality) {
    if (this.attach({ copyId: l.copyId, at: l.at, play: l.play, announce: l.announce }, l.token) == null) return
    const asking = this.server.live?.(l.copyId, q)
    if (!asking) return this.beginStream(l, q)
    void asking.catch((): LiveAnswer => ({ status: "ok" })).then((ans) => {
      if (!this.isCurrent(l.token)) return
      if (ans.status !== "busy") return this.beginStream(l, q)
      const msg = busyMessage(ans.holders, this.settings.live.serverName(l.copyId))
      if (q !== "orig" && !(l.copy && this.rules.needsLive?.(l.copy))) {
        // a picked quality the server cannot make: the Copy plays as it is
        this.say(`${msg}: back to Original`, LIVE_MESSAGE_MS)
        this.set({ quality: "orig" })
        return void this.openCopy(l.copyId, l.at, l.play, { announce: l.announce })
      }
      // the Copy needs the stream: it waits, with no Copy playing, until the Player asks again
      this.keep(l.at, l.play)
      this.release()
      this.set({ busy: msg, phase: "busy" })
    })
  }

  private beginStream(l: CopyLoad, q: LiveQuality) {
    const el = this.el
    if (!el || !this.isCurrent(l.token)) return
    if (!this.liveEl?.start(el, l.copyId, q, l.at, () => void this.liveFailed(l.copyId, q))) {
      this.say("This browser plays no Live stream: back to Original", 3000)
      this.set({ quality: "orig" })
      this.hooks.load?.({ ...l, live: false })
      return
    }
    // seeks snap to segment starts, where every segment begins on a keyframe (home-server-spec 7.2)
    this.load(l.token, { keyframes: liveSegmentStarts(l.copy?.durationS ?? this.video?.durationS ?? null) })
  }

  /** A Live stream failed outside the element's `error` (hls.js giving up): as an element error on a Live stream. */
  private async liveFailed(copyId: number, q: LiveQuality) {
    const el = this.el
    if (this.s.copyId !== copyId || this.s.quality !== q || !el || !this.canFallBack(copyId)) return
    const pos = this.isStarted ? el.currentTime : this.pend.at
    const play = this.isStarted ? this.plays : this.pend.play
    if (await this.homeDropped(copyId, pos, play)) return
    await this.fallBackToOriginal(copyId, q, pos, play)
  }

  /** A Live stream failed: a busy server is said; either way the Copy plays on at Original from the same place. */
  private async fallBackToOriginal(copyId: number, q: LiveQuality, pos: number, play: boolean) {
    const ans = await this.server.live?.(copyId, q).catch((): LiveAnswer => ({ status: "ok" }))
    if (this.closed || this.s.copyId !== copyId || this.s.quality !== q) return
    const o = this.settings.live
    this.say(ans?.status === "busy" ? `${busyMessage(ans.holders, o.serverName(copyId))}: back to Original` : `The ${qualityLabel(q)} Live stream stopped: back to Original`, LIVE_MESSAGE_MS)
    this.set({ quality: "orig" })
    void this.openCopy(copyId, pos, play)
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
    const play = this.isStarted ? this.plays : this.pend.play // not `!el.paused`: Chrome marks it paused first (#281)
    // a Home Server Copy asks the Home Server first: its drop and hold win over the retry policy (#279)
    if (await this.homeDropped(id, pos, play)) return
    if (!this.isCurrent(token)) return
    if (this.s.quality !== "orig" && this.canFallBack(id)) return void this.fallBackToOriginal(id, this.s.quality, pos, play)
    const counts = { decodeRetried: this.decodeRetried.has(id), netTries: this.netTries, outageTries: this.outageTries, hiccupTries: this.hiccups.get(id) ?? 0 }
    // Ask why, with what the side's adapter offers (both sides ask the file since #281; the TV also refreshes the Video):
    // nothing answering is an outage; the Copy gone from the Video, or its file not served, is a Copy lost.
    const srv = this.server
    let answered = false
    let intact = true
    let cur: CopyDto | undefined
    if (srv.video) {
      const videoId = this.resume?.videoId ?? this.video?.id
      const fresh = videoId != null ? ((await srv.video(videoId).catch(() => null)) ?? null) : null
      if (!this.isCurrent(token)) return
      if (fresh) {
        answered = true
        this.video = fresh
        this.hooks.refreshed?.(fresh)
      }
      cur = this.find(id)
      intact = !!cur && cur.available && !cur.missing
    }
    let status: number | null = null
    let fallbackReady: boolean | undefined
    if (srv.fileStatus) {
      status = (await srv.fileStatus(id).catch(() => null)) ?? null
      if (!this.isCurrent(token)) return
      if (status != null) answered = true
      if (status === 503 && this.settings.prepareFallbacks) {
        // web: the 503 may be a Fallback not made yet
        const info = (await srv.copyInfo?.(id).catch(() => null)) ?? null
        if (!this.isCurrent(token)) return
        fallbackReady = !(info && info.playback !== "native" && readPrepare(info.fallback).kind !== "ready")
      }
      if (status != null && status !== 503 && (status < 200 || status >= 300)) intact = false // a 404: the file is gone
    }
    const act: PlayErrorAction = onPlayError({ serverAnswered: answered, code, intact, fileStatus: status ?? undefined, fallbackReady, ...counts })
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
    if (srv.video && !cur) return // the Copy is not in the Video as last known: nothing to load again
    void this.openCopy(id, pos, play)
  }
}
