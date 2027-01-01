// The TV Player (docs/tv-spec.md 6, 3.3, 2.5): the whole video letterboxed in the left column, a standalone lyrics column on
// the right, the zones the arrows reach (lyrics, tag row, button row, Chapter and Copy lists), the Netflix-style OSD, the
// Playlist without its panel, the keyframe-snapped seeks, Resume and views, and the Video's Audio settings through the
// Web Audio chain. Pure parts live next to it: zones.ts (the key table), seekStep.ts, lyrics.ts, osd.ts, copyList.ts,
// tags.ts, playlistOps.ts, audioChain.ts, hues.ts.
import { useEffect, useMemo, useRef, useState } from "preact/hooks"
import type { AudioState } from "../shared/audio"
import type { ScriptKey } from "../shared/lyrics/types"
import { abInside, abLoopTarget, chapterLoopSpan, clampTime, fmtClock } from "../shared/playerMath"
import { stepFrom, type PlayingFrom } from "../shared/playingFrom"
import { current, widenToVideo, type Playlist } from "../shared/playlist"
import { ENDED_LABEL, entryRange, nextEntry, nextLabel, openAt, prevEntry, prevLabel, reachedEnd, resumeAllowed, seekWidens } from "../shared/playlistPlayer"
import { SeekThrottle } from "../shared/seekThrottle"
import type { ChapterDto, CopyDto, SongDto, VideoDto } from "../shared/types"
import { AudioEngine } from "../web/audioEngine"
import { artistSlot } from "../web/ui"
import { AudioChain, audioTag, type AudioMode } from "./audioChain"
import { REMUX_MESSAGE, failedMessage } from "./copies"
import { qualityLabel, qualityOptions, type LiveQuality } from "../shared/liveQuality"
import { copyRows } from "./copyList"
import { api, mediaCors, url, writes } from "./data"
import { useKeyHandler } from "./input"
import { lyricsView, nextScript, noLyricsReason, songTarget } from "./lyrics"
import { openTag } from "./open"
import { tvCopyRules } from "./playbackCopies"
import { tvLiveElement } from "./playbackLive"
import { tvPlaybackServer } from "./playbackServer"
import { PlaybackSession, initialPlaybackState, type PlaybackState } from "../shared/playback/session"
import { rememberServerName, tvSettings } from "./serverName"
import { holdScreenSaver } from "./screenSaver"
import { OSD_FADE_MS, chapterLine, nextUp, osdVisible, pct } from "./osd"
import { backdropStill } from "./glow"
import { LyricsColumn, PlList, WallClock, type ListRow, type LyricsCtl } from "./PlayerParts"
import { playerOnScreen } from "./sendPoll"
import { activePlaylist, buttonFaces, entryStart, pressRepeat, pressShuffle, resolveOpen, setActivePlaylist } from "./playlistOps"
import { libraryOrder } from "./rails"
import type { Nav } from "./screen"
import { REPEAT, SHUFFLE, SongMark, stripSprite } from "./ui"
import { SCRUB_COMMIT_MS, cancel as cancelScrub, commitTarget, step as scrubStep, type ScrubPreview } from "./scrubPreview"
import { REW_FF_S, heldSeekStep, nextSeekStep, repeatDue, stepLabel, type SeekRamp } from "./seekStep"
import { focusableTags, infoTexts, playingFromText } from "./tags"
import { BUTTONS, initialZone, reduceZone, type Fx, type ZoneCtx, type ZoneState } from "./zones"

/** Desktop development runs muted (no stray sound while testing); on the TV the Player is not muted. */
const muted = () => typeof window !== "undefined" && (!window.tuvaTv || /[?&]mute=1\b/.test(location.search))

// Session preferences (kept across Videos until the app is closed): lyrics shown, the Script.
let lyricsOnPref = true
let scriptPref: ScriptKey = "cyrillic"

const songCache = new Map<string, SongDto>()
async function songFor(id: string): Promise<SongDto | null> {
  const hit = songCache.get(id)
  if (hit) return hit
  try {
    const s = await api.song(id)
    songCache.set(id, s)
    return s
  } catch {
    return null
  }
}



export interface PlayerProps {
  videoId: string
  startS: number | null
  playingFrom: PlayingFrom
  /** The route's hint; the active Playlist lives in playlistOps (set by the Shuffle that starts one). */
  playlist: Playlist | null
  nav: Nav
  active: boolean
  /** Replace this screen with another Video (stepping must not pile screens up). */
  step: (videoId: string, o: { startS: number | null; playlist: Playlist | null }) => void
}

export function Player({ videoId, startS, playingFrom, nav, active, step }: PlayerProps) {
  const vid = useRef<HTMLVideoElement>(null)
  const elRef = useRef<HTMLVideoElement | null>(null) // the element as last mounted, for the cleanup (the ref may be nulled by then)
  const [gen, setGen] = useState(0) // a new <video> element: the Web Audio chain captured the old one and failed
  const [video, setVideo] = useState<VideoDto | undefined>(() => nav.data.videos.find((v) => v.id === videoId))
  const [pl, setPlState] = useState<Playlist | null>(() => {
    const r = resolveOpen(activePlaylist(), videoId) // opened from elsewhere: jumps to that Entry, else the Playlist ends
    setActivePlaylist(r)
    return r
  })
  const [chapters, setChapters] = useState<ChapterDto[]>([])
  // the Playback session (src/shared/playback): the load token, attaching a Copy, the Keyframe index; rendered from its state
  const [ps, setPs] = useState<PlaybackState>(initialPlaybackState)
  const [session] = useState(() => {
    const s = new PlaybackSession({ server: tvPlaybackServer, settings: tvSettings, copies: tvCopyRules, live: tvLiveElement })
    s.subscribe(setPs)
    return s
  })
  const phase = ps.phase
  const copyId = ps.shownId
  const quality = ps.quality // Original on every play, never remembered (home-server-spec 7.1)
  const [t, setT] = useState(0)
  // the committed playhead for the lyrics backdrop, read through a stable function so playing never re-renders the column
  const tNow = useRef(0)
  tNow.current = t
  const [playhead] = useState(() => () => tNow.current)
  const [paused, setPaused] = useState(true)
  const [needsEnter, setNeedsEnter] = useState(false)
  const [zs, setZsState] = useState<ZoneState>(initialZone())
  const [awakeAt, setAwakeAt] = useState(() => Date.now())
  const [, setTick] = useState(0)
  const [flash, setFlash] = useState<{ text: string; n: number } | null>(null)
  const [badge, setBadge] = useState<string | null>(null)
  const [lyricsOn, setLyricsOnState] = useState(lyricsOnPref)
  const [scriptTick, setScriptTick] = useState(0)
  const [verPick, setVerPick] = useState<{ songId: string; idx: number } | null>(null) // a Version chosen with the remote, for this Song
  const [song, setSong] = useState<SongDto | null | undefined>(undefined)
  const [audioMode, setAudioMode] = useState<AudioMode>("none")
  const [resumeMark, setResumeMark] = useState<number | null>(null)
  const [scrub, setScrubState] = useState<ScrubPreview | null>(null) // the scrub preview (scrubPreview.ts): the video plays on
  const [chLoop, setChLoop] = useState<string | null>(null) // Repeat: chapter (TV only): the looped Chapter's id, never kept

  // ---- mutable state that handlers read ----
  const R = useRef({
    viewed: false, // one view per Player visit, the first time playback starts (spec 2.5)
    seekTarget: null as number | null, // the last requested seek while in flight or queued: a new scrub preview starts from it
    scrub: null as ScrubPreview | null,
    scrubTimer: 0 as unknown as ReturnType<typeof setTimeout>,
    ramp: null as SeekRamp | null,
    flatAt: null as number | null, // the last MediaRewind/FastForward step: a held one steps at the hold pace
    entryDone: false, // the Playlist Entry's end was handled once; cleared when the playhead is back inside it
    clArmed: false, // the playhead has been inside the looped Chapter since the last user seek: reaching its end jumps back
    lastPos: 0,
    audio: null as Promise<AudioState | null> | null,
    audioStarted: false,
    audioOff: false,
    seekWrite: 0 as unknown as ReturnType<typeof setTimeout>,
    flashTimer: 0 as unknown as ReturnType<typeof setTimeout>,
    badgeTimer: 0 as unknown as ReturnType<typeof setTimeout>,
    awakeTimer: 0 as unknown as ReturnType<typeof setTimeout>,
    flashN: 0,
    alive: true,
  })
  const throttle = useRef(
    new SeekThrottle((to) => {
      const v = vid.current
      if (v) v.currentTime = to
    }),
  )
  const chain = useRef(
    new AudioChain({
      probe: () => AudioEngine.probe(),
      build: (el) => {
        const e = AudioEngine.for(el)
        return { set: (s) => e.set(s), dispose: () => e.dispose() }
      },
    }),
  )
  const lyricsCtl = useRef<LyricsCtl | null>(null)
  const PL = useRef(pl)
  PL.current = pl
  session.allowResume(resumeAllowed(!!pl)) // inside a Playlist no Resume position is written (spec 4.8)
  const ZS = useRef(zs)
  ZS.current = zs
  // handlers, re-assigned every render so listeners never see a stale closure
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const E = useRef({} as Record<string, (...a: any[]) => any>)

  // ---- derived ----
  const copies = video?.copies ?? []
  const copy = copies.find((c) => c.id === copyId) ?? null
  const durationNow = (): number | null => {
    const d = vid.current?.duration
    return d != null && Number.isFinite(d) && d > 0 ? d : (copy?.durationS ?? video?.durationS ?? null)
  }
  const duration = durationNow()
  const playable = (id: string) => nav.data.videos.find((v) => v.id === id)?.available === true
  const titleOf = (id: string) => nav.data.videos.find((v) => v.id === id)?.title ?? `Video ${id}`
  const range = pl ? entryRange(current(pl), chapters, duration) : null
  const { chapter: curChapter, target } = songTarget(chapters, t, video ?? { songId: null, versionId: null })
  const targetId = target?.songId ?? null
  const picked = song && verPick?.songId === song.id ? (song.versions[verPick.idx]?.id ?? null) : null
  const lview = useMemo(() => (song ? lyricsView(song, picked ?? target?.versionId ?? null, scriptPref) : null), [song, picked, target?.versionId, scriptTick])
  const hasLyrics = !!lview && lview.script != null && lview.lines.length > 0
  const reason: string | null = hasLyrics ? null : targetId && song === undefined ? "Loading lyrics…" : (noLyricsReason(target, song) ?? (lview ? "This Version has no text" : null))
  const showLyrics = lyricsOn && hasLyrics
  const tags = video ? focusableTags(video) : []
  const rows = copyRows(copies, copyId)
  const chIdx = curChapter ? chapters.indexOf(curChapter) : -1
  const qualities: LiveQuality[] = copy ? qualityOptions(copy.width, copy.height) : ["orig"]
  const zctx: ZoneCtx = {
    hasLyrics,
    lyricsShown: showLyrics,
    versionCount: lview?.versions.length ?? 0,
    tagCount: tags.length,
    chapterCount: chapters.length,
    currentChapter: chIdx,
    copySwitchable: rows.map((r) => r.switchable),
    currentCopy: Math.max(0, rows.findIndex((r) => r.playing)),
    qualityCount: qualities.length,
    currentQuality: Math.max(0, qualities.indexOf(quality)),
    scrubbing: scrub != null,
  }
  // Repeat: chapter (docs/tv-spec.md 6.7): the looped Chapter from its start to the next one's, else the Video's end
  const clSpan = chLoop ? chapterLoopSpan(chapters, (c) => c.id, chLoop, duration) : null
  const S = useRef({ video, copies, chapters, range, duration, playable, zctx, clSpan, curChapter, chLoop })
  S.current = { video, copies, chapters, range, duration, playable, zctx, clSpan, curChapter, chLoop }

  // ---- the little things: OSD wake, flashes, badge ----
  const wake = () => {
    setAwakeAt(Date.now())
    clearTimeout(R.current.awakeTimer)
    R.current.awakeTimer = setTimeout(() => {
      // the OSD fades and takes the focus with it: a zone left alone closes back to the video, as the scrub bar does
      if (ZS.current.zone !== "video") setZone({ ...ZS.current, zone: "video" })
      setTick((n) => n + 1)
    }, OSD_FADE_MS + 60)
  }
  const say = (text: string, ms = 2400) => {
    const r = R.current
    setFlash({ text, n: ++r.flashN })
    clearTimeout(r.flashTimer)
    r.flashTimer = setTimeout(() => setFlash(null), ms)
    wake()
  }
  const showBadge = (text: string) => {
    const r = R.current
    setBadge(text)
    clearTimeout(r.badgeTimer)
    r.badgeTimer = setTimeout(() => setBadge(null), 900)
  }
  const setScrub = (p: ScrubPreview | null) => {
    R.current.scrub = p
    if (!p) clearTimeout(R.current.scrubTimer)
    setScrubState(p)
  }
  const setZone = (z: ZoneState) => {
    ZS.current = z
    setZsState(z)
  }
  const commitPl = (next: Playlist | null) => {
    PL.current = next
    session.allowResume(resumeAllowed(!!next))
    setActivePlaylist(next)
    setPlState(next)
  }

  // ---- Resume (spec 2.5) ----
  // the session writes it (src/shared/playback/session.ts): throttled, on events, and on leave
  const writeResume = () => session.writeResume()
  session.resume = { videoId, duration: () => S.current.duration, fallbackPosition: () => R.current.lastPos }

  // ---- loading a Copy ----
  // The session opens the Video, retries and fails over (src/shared/playback/session.ts); it calls `attach` (the
  // `load` hook) to give the element the Copy under its load token: the file, or a Live stream.
  const attach = (c: CopyDto, at: number, play: boolean, announce: boolean, token: number, live: boolean) => {
    if (!vid.current) return
    throttle.current.reset()
    R.current.seekTarget = null
    setScrub(cancelScrub(R.current.scrub)) // a preview of the old Copy never lands on the new one
    setNeedsEnter(false)
    // a Live stream is the session's (it asks for the playlist first and starts it through `tvLiveElement`); this gives a file
    // the session polls the Keyframe index while the Copy is indexed (202): exact seeks until it arrives
    if (!live) session.attach({ copyId: c.id, at, play, announce, src: url(c.url), keyframes: "poll" }, token)
  }

  const pickCopy = (index: number) => {
    const row = S.current.copies[index]
    if (row) session.pickCopy(row.id) // exact seek at the same time; the choice is never remembered
  }

  /** The quality list's row `index` (home-server-spec 7.1): the session asks a busy server first, so the play goes on as it was. */
  const pickQuality = (index: number) => {
    const c = S.current.copies.find((x) => x.id === session.state.copyId)
    const q = c ? qualityOptions(c.width, c.height)[index] : undefined
    if (q) void session.pickQuality(q)
  }

  // ---- seeking (spec 3.3) ----
  /**
   * An exact, unthrottled seek (the arrows preview instead and snap their one seek in `commitScrub`, #288). `internal`:
   * not the user's (not written, no Entry widening). Any seek drops a scrub preview.
   */
  const seekTo = (to: number, internal = false) => {
    if (R.current.scrub) setScrub(null)
    const v = vid.current
    if (!v || v.readyState === 0) return
    const dur = Number.isFinite(v.duration) ? v.duration : null
    const c = clampTime(to, dur)
    const rg = S.current.range
    if (!internal && PL.current && rg && seekWidens(rg, c)) commitPl(widenToVideo(PL.current)) // past the Chapter Entry's end: a Video Entry now
    if (!internal) session.produced() // the user's seek: written
    // a user seek re-judges the Chapter loop, as the browser's A-B loop: out of it playback is free, back in it loops again
    const cl = S.current.clSpan
    if (!internal && cl) R.current.clArmed = abInside(cl, c)
    R.current.seekTarget = c
    throttle.current.request(c, false)
    setT(c)
  }
  /** `held`: an auto-repeat of the key (input.ts), which keeps the rung and the hold pace instead of climbing (spec 6.3). */
  const seekBy = (dir: 1 | -1, kind: "ramp" | "flat", held = false) => {
    const v = vid.current
    if (!v || !session.started) return
    const now = performance.now()
    let stepS = REW_FF_S
    if (kind === "ramp") {
      const x = held ? heldSeekStep(R.current.ramp, dir, now) : nextSeekStep(R.current.ramp, dir, now)
      if (!x) return
      R.current.ramp = x.ramp
      stepS = x.step
    } else {
      if (held && !repeatDue(R.current.flatAt, now)) return
      R.current.flatAt = now
    }
    // the step moves the scrub preview, not the video (#288): one seek lands when the steps stop
    const playhead = R.current.seekTarget ?? v.currentTime
    const p = scrubStep(R.current.scrub, dir, stepS, now, playhead, durationNow())
    setScrub(p)
    clearTimeout(R.current.scrubTimer)
    R.current.scrubTimer = setTimeout(() => E.current.commitScrub!(), SCRUB_COMMIT_MS)
    showBadge(stepLabel(dir, stepS))
  }
  /** The preview's one seek: keyframe-snapped from its origin, unthrottled (after the idle gap, or Enter at once). */
  const commitScrub = () => {
    const p = R.current.scrub
    if (!p || !R.current.alive) return
    setScrub(null)
    const to = commitTarget(p, session.keyframes)
    if (to != null) seekTo(to)
    wake()
  }

  const toggle = () => {
    const v = vid.current
    if (!v || !session.started) return
    if (v.paused) void v.play().catch(() => setNeedsEnter(true))
    else v.pause()
  }

  // ---- the Playlist (spec 6.7) ----
  /** Make `next`'s current Entry the one on screen: a Chapter Entry of this Video is a seek, another Video replaces the screen. */
  const goTo = async (next: Playlist, label?: string) => {
    const e = current(next)
    if (!e) return
    if (label) say(label, 2600)
    if (e.videoId === videoId) {
      const s = entryStart(next, S.current.chapters)
      commitPl(s.pl)
      R.current.entryDone = false
      seekTo(s.startS ?? 0, true)
      void vid.current?.play().catch(() => {})
      return
    }
    const chs = e.chapterId !== undefined ? await api.chapters(e.videoId).catch(() => null) : null
    const s = entryStart(next, chs)
    commitPl(s.pl)
    writeResume()
    step(e.videoId, { startS: s.startS, playlist: s.pl })
  }

  /** The Entry is over (the Video ended, or a Chapter Entry reached the next Chapter): Repeat one restarts it, else the Playlist advances. */
  const entryEnded = () => {
    const r = R.current
    const v = vid.current
    const cur = PL.current
    if (!cur || !v || r.entryDone) return
    r.entryDone = true
    const m = nextEntry(cur, "end", S.current.playable)
    if (m.kind === "restart") {
      if (m.pl !== cur) commitPl(m.pl)
      seekTo(S.current.range?.start ?? 0, true)
      r.entryDone = false
      void v.play().catch(() => {})
    } else if (m.kind === "ended") {
      v.pause() // paused on the last frame
      say(ENDED_LABEL, 6000)
    } else if (m.kind === "move") {
      void goTo(m.pl, nextLabel(titleOf(current(m.pl)!.videoId)))
    }
  }

  /** `<` `>`: the Playlist when one is active, else Playing from. */
  const stepKey = (dir: 1 | -1) => {
    const cur = PL.current
    if (cur) {
      if (dir === 1) {
        const m = nextEntry(cur, "key", S.current.playable)
        if (m.kind === "none") return say("End of the Playlist")
        if (m.pl !== cur) commitPl(m.pl)
        return void goTo(m.pl, nextLabel(titleOf(current(m.pl)!.videoId)))
      }
      const back = prevEntry(cur, S.current.playable)
      if (!back) return say("Start of the Playlist")
      return void goTo(back, prevLabel(titleOf(current(back)!.videoId)))
    }
    const id = stepFrom(playingFrom, videoId, dir, S.current.playable)
    if (id == null) return say("Nothing else in this list")
    writeResume()
    step(id, { startS: null, playlist: null })
  }

  const setLyricsOn = (on: boolean) => {
    lyricsOnPref = on
    setLyricsOnState(on)
  }

  // ---- the effects of a key (zones.ts decides, this does) ----
  const runFx = (fx: Fx, held = false) => {
    switch (fx.t) {
      case "toggle": return toggle()
      case "play": return void vid.current?.play().catch(() => setNeedsEnter(true))
      case "pause": return vid.current?.pause()
      case "seek": return seekBy(fx.dir, fx.kind, held)
      case "scrubCommit": return E.current.commitScrub!()
      case "scrubCancel": return setScrub(cancelScrub(R.current.scrub))
      case "page": return lyricsCtl.current?.page(fx.dir)
      case "lyrics": {
        if (!hasLyrics) return say(reason ?? "No lyrics")
        const on = fx.on === "toggle" ? !lyricsOn : fx.on
        setLyricsOn(on)
        return say(on ? "Lyrics on" : "Lyrics off", 1400)
      }
      case "version": {
        if (!song || !lview || lview.versions.length < 2) return say(hasLyrics ? "Only one Version of this Song" : (reason ?? "No lyrics"), 1800)
        const idx = (lview.versionIdx + 1) % lview.versions.length
        setVerPick({ songId: song.id, idx })
        if (!lyricsOn) setLyricsOn(true)
        return say(`Version: ${lview.versions[idx]!.label}`, 1600)
      }
      case "script": {
        if (!lview || !lview.script) return say(reason ?? "No lyrics to switch")
        const n = nextScript(lview.present, lview.script)
        if (!n || n === lview.script) return say("Only one Script in this Version", 1800)
        scriptPref = n
        setScriptTick((k) => k + 1)
        return say(`Script: ${n}`, 1400)
      }
      case "step": return stepKey(fx.dir)
      case "tag": {
        const tag = tags[fx.index]
        if (!tag) return
        writeResume()
        return openTag(tag, nav) // leaves the Player: the grid replaces it, Back returns to where the Video was opened from
      }
      case "button": {
        if (fx.id === "shuffle") {
          const res = pressShuffle(PL.current, libraryOrder(nav.data.videos).map((x) => x.id), videoId)
          if (res.pl !== PL.current) commitPl(res.pl)
          return say(res.label)
        }
        const here = S.current.curChapter
        const res = pressRepeat(PL.current, S.current.chLoop, here ? { id: here.id, title: here.title } : null)
        if (res.pl !== PL.current) commitPl(res.pl)
        if (res.chLoop !== S.current.chLoop) {
          setChLoop(res.chLoop)
          R.current.clArmed = res.chLoop != null // turned on from inside the Chapter
        }
        return say(res.label, 2600)
      }
      case "chapter": {
        const c = S.current.chapters[fx.index]
        if (!c) return
        seekTo(c.startS) // Chapters are exact
        void vid.current?.play().catch(() => {})
        return
      }
      case "copy": return pickCopy(fx.index)
      case "quality": return void pickQuality(fx.index)
      case "copyBlocked": {
        const row = rows[fx.index]
        return say(row?.viaRemux ? REMUX_MESSAGE : "Copy unavailable", 3000)
      }
      case "say": return say(fx.text, 1800)
      case "leave":
        writeResume() // before the library is re-read (TV-6); the unmount's write comes only after paint in Preact 11
        return nav.back()
    }
  }

  useKeyHandler(active, (k) => {
    wake()
    if (k.action === "char") {
      if (k.char !== " ") return false
      toggle()
      return true
    }
    const res = reduceZone(ZS.current, k.action, S.current.zctx)
    if (res.state !== ZS.current) setZone(res.state)
    for (const fx of res.fx) runFx(fx, k.repeat === true)
    return res.handled
  })

  // ---- media event handlers (re-assigned each render; the listeners below call through E) ----
  // the Copy's metadata: the session applies the start position, goes "ready" and plays (or not) as pending said;
  // errors are the session's too (retry, failover: src/shared/playback/retry.ts, audit TV-2)
  session.video = S.current.video ?? null
  session.say = say
  session.hooks = {
    prime: () => {
      if (muted()) vid.current!.muted = true
    },
    started: ({ at, announce }) => {
      R.current.lastPos = at
      setT(at)
      if (announce) say(`Resuming at ${fmtClock(at)}`)
    },
    playRefused: () => setNeedsEnter(true),
    load: ({ copyId: id, copy, at, play, announce, token, live }) => {
      const c = copy ?? S.current.copies.find((x) => x.id === id)
      if (c) attach(c, at, play, announce, token, live)
    },
    emptied: () => setPaused(true),
    // the session asked the server after an error: show the fresh Video
    refreshed: (fresh) => {
      S.current.video = fresh
      S.current.copies = fresh.copies
      setVideo(fresh)
    },
  }
  E.current.onPlay = () => {
    const v = vid.current!
    const r = R.current
    session.produced()
    setPaused(false)
    setNeedsEnter(false)
    if (!r.audioStarted && !r.audioOff) {
      r.audioStarted = true
      void (async () => {
        const st = await (r.audio ?? Promise.resolve(null))
        const res = await chain.current.start(v, st, setAudioMode)
        if (!r.alive) return
        setAudioMode(res.mode)
        if (res.why) console.warn(`[tv audio] untouched: ${res.why}`)
        if (res.tainted) {
          // the context captured this element and then failed: its sound cannot be given back, so a new element plays instead
          r.audioOff = true
          session.setPending({ at: v.currentTime, play: !v.paused, announce: false })
          setGen((g) => g + 1)
        }
      })()
    }
  }
  E.current.onPlaying = () => {
    const r = R.current
    if (!r.viewed) {
      r.viewed = true
      writes.view(videoId) // one view per Player visit (spec 2.5); counted inside a Playlist too
    }
  }
  E.current.onPause = () => {
    const v = vid.current!
    setPaused(true)
    session.restartResumeClock()
    if (session.started) {
      R.current.lastPos = v.currentTime
      writeResume()
    }
    setT(v.currentTime)
  }
  E.current.onSeeked = () => {
    const v = vid.current!
    const r = R.current
    throttle.current.landed()
    if (!throttle.current.busy) r.seekTarget = null
    setT(v.currentTime)
    r.lastPos = v.currentTime
    clearTimeout(r.seekWrite)
    r.seekWrite = setTimeout(() => E.current.writeResume!(), 400) // one write per burst of seeks
  }
  E.current.onTime = () => {
    const v = vid.current!
    const r = R.current
    if (!session.started) return
    const now = v.currentTime
    // the Chapter loop first, before the playhead is shown past its end: there it would be in the next Chapter for one
    // tick, and the lyrics (and the backdrop with them) would switch to that Chapter's Song and back
    const cl = S.current.clSpan
    if (cl) {
      if (abInside(cl, now) && now < cl.b) r.clArmed = true
      const back = !v.seeking ? abLoopTarget(cl, now, false, r.clArmed) : null
      if (back != null) {
        seekTo(back, true) // also before the Entry's end (a Chapter Entry ends at the same place)
        return
      }
    }
    r.lastPos = now
    if (!throttle.current.busy) setT(now)
    session.tickResume() // every 5 s while playing
    const rg = S.current.range
    if (PL.current && rg?.end != null) {
      if (reachedEnd(rg, now)) {
        if (!r.entryDone && !v.seeking) entryEnded()
      } else if (now < rg.end - 0.5) r.entryDone = false
    }
  }
  E.current.onEnded = () => {
    const v = vid.current!
    const cl = S.current.clSpan
    if (cl && R.current.clArmed) {
      // the last Chapter loops from the Video's end
      seekTo(cl.a, true)
      void v.play().catch(() => {})
      return
    }
    if (PL.current) return entryEnded()
    v.currentTime = 0 // Playing from: a Video opened this way loops itself (spec 4.4)
    void v.play().catch(() => {})
  }
  E.current.writeResume = writeResume
  useEffect(() => {
    // what a Video sent to the TV writes before this Player is replaced (tv-spec 12)
    const write = () => E.current.writeResume!()
    playerOnScreen.writeResume = write
    return () => {
      if (playerOnScreen.writeResume === write) playerOnScreen.writeResume = null
    }
  }, [])
  /** Follow another player's Resume position: seek there without writing it back (TV-8). */
  E.current.adoptTo = (to: number) => seekTo(to, true)
  E.current.say = say
  E.current.commitScrub = commitScrub

  // ---- mount: media listeners ----
  useEffect(() => {
    const el = vid.current
    if (!el) return
    elRef.current = el
    // an element that was replaced or removed may still fire a last event: only the current one counts
    const on = (ev: string, name: string) => el.addEventListener(ev, (e) => vid.current === el && E.current[name]!(e))
    session.setElement(el) // the session listens for the metadata; a replaced element no longer counts there either
    on("play", "onPlay")
    on("playing", "onPlaying")
    on("pause", "onPause")
    on("seeked", "onSeeked")
    on("timeupdate", "onTime") // never requestVideoFrameCallback: it fires for the first frame only on the TV (spec 3.3)
    on("ended", "onEnded")
  }, [gen])

  // a new element after the Web Audio chain failed: put the same Copy back at the same time
  useEffect(() => {
    if (gen === 0) return
    const c = S.current.copies.find((x) => x.id === session.state.copyId)
    if (c) void session.openCopy(c.id, session.pending.at, session.pending.play)
  }, [gen])

  // ---- mount: open ----
  useEffect(() => {
    const r = R.current
    r.alive = true
    void rememberServerName() // for "… is busy streaming to …" (#282)
    let cancelled = false
    void (async () => {
      // the shared Resume position may have moved since the library loaded (the browser): ask once
      const fresh = (await api.video(videoId).catch(() => null)) ?? S.current.video
      if (cancelled) return
      if (!fresh) return session.show("unavailable")
      S.current.video = fresh
      S.current.copies = fresh.copies
      session.setKnown(fresh.resumeS)
      setVideo(fresh)
      session.open(fresh, (c) => {
        if (!c) return { at: startS ?? fresh.resumeS ?? 0 }
        const inPl = !!PL.current
        const at = openAt({ t: startS, resumeS: fresh.resumeS, durationS: c.durationS ?? fresh.durationS }, inPl)
        const announce = startS == null && at > 0 && !inPl
        setResumeMark(announce ? at : null)
        return { at, announce }
      })
    })()
    // chapters (Chapter list, lyrics follow the Chapter) and the Video's Audio settings
    api.chapters(videoId).then((cs) => !cancelled && setChapters([...cs].sort((a, b) => a.startS - b.startS))).catch(() => {})
    r.audio = api
      .audio(videoId)
      .then((a) => a.state)
      .catch(() => null)
    void r.audio.then((st) => chain.current.warm(st))
    // the library moves under the Player: a Root unmounting under the playing Copy, or a Copy coming back
    const poll = setInterval(() => {
      api
        .video(videoId)
        .then((v) => {
          if (!r.alive) return
          S.current.video = v
          S.current.copies = v.copies
          setVideo(v)
          // the browser moved the Resume position while this Player sat paused: follow it
          const to = session.followResume(v.resumeS)
          if (to != null) {
            E.current.adoptTo!(to)
            E.current.say!(`Resume moved to ${fmtClock(to)} by another player`, 2600)
          }
        })
        .catch(() => {})
    }, 10_000)
    const leave = () => E.current.writeResume!()
    const vis = () => document.visibilityState === "hidden" && leave()
    window.addEventListener("pagehide", leave)
    document.addEventListener("visibilitychange", vis)
    wake()
    return () => {
      cancelled = true
      r.alive = false
      session.leave() // leaving the Player writes the position; stale loads and the Keyframe poll stop
      clearInterval(poll)
      for (const k of ["seekWrite", "flashTimer", "badgeTimer", "awakeTimer", "scrubTimer"] as const) clearTimeout(r[k])
      window.removeEventListener("pagehide", leave)
      document.removeEventListener("visibilitychange", vis)
      chain.current.dispose()
      const v = vid.current ?? elRef.current
      if (v) {
        v.pause()
        v.removeAttribute("src")
        v.load()
      }
    }
  }, [])

  // the Video moved under the Player (poll, error refresh): a lost Copy fails over; a Copy back after "unavailable" plays again
  useEffect(() => {
    if (!video) return
    // a busy server (a Live stream) is asked again once per library poll: the session knows which Video is new (#282)
    session.copiesChanged(video, !paused || session.pending.play)
  }, [video, phase])

  // the Song under the playhead: the Chapter's, else the Video's
  useEffect(() => {
    let alive = true
    if (!targetId) return setSong(null)
    setSong(undefined)
    void songFor(targetId).then((s) => alive && setSong(s))
    return () => {
      alive = false
    }
  }, [targetId])

  // the strip image, fetched as the Player opens so the first scrub preview has its thumbnail at once (#288)
  const stripUrl = video?.thumbnail?.strip?.url ?? null
  useEffect(() => {
    if (!stripUrl) return
    const img = new Image()
    img.src = url(stripUrl)
  }, [stripUrl])

  // the TV's screensaver stays off only while the Video plays (paused, failed or left: it may come on)
  const playing = !paused && phase === "ready"
  useEffect(() => {
    if (!playing) return
    holdScreenSaver(true)
    return () => holdScreenSaver(false)
  }, [playing])

  // ---- render ----
  const z = zs.zone
  const pinned = paused || phase !== "ready"
  const osdOn = osdVisible({ now: Date.now(), wokeAt: awakeAt, paused: pinned, zonePinned: false })
  const listOpen = z === "chapters" || z === "copies" || z === "qualities"
  const topOn = osdOn && !listOpen
  const faces = buttonFaces(pl, clSpan != null, chapters.length > 0)
  const next = nextUp({
    t,
    durationS: duration,
    chapters,
    entry: pl ? { end: range?.end ?? duration, nextTitle: () => nextEntryTitle(pl, nav, playable) } : null,
  })
  const poster = video?.thumbnail ? url(video.thumbnail.poster) : null
  const tagLine = infoTexts(copy, audioTag(audioMode))
  // the clock and the Chapter line follow a scrub preview; the fill, lyrics and backdrop follow the committed time
  const shownT = scrub?.at ?? t
  const strip = video?.thumbnail?.strip ?? null
  const stripDur = video?.durationS ?? duration
  const thumbStyle = scrub && strip && stripDur ? { ...stripSprite(strip, stripDur, scrub.at), aspectRatio: strip.frameWidth && strip.frameHeight ? `${strip.frameWidth} / ${strip.frameHeight}` : "16 / 9" } : null

  const chapterRows: ListRow[] = chapters.map((c, i) => ({
    key: c.id,
    lead: fmtClock(c.startS),
    title: c.title || "untitled",
    song: !!c.songId,
    marks: c.suggested ? [{ text: "suggested", cls: "sug" }] : [],
    current: i === chIdx,
    focused: z === "chapters" && i === zs.row,
    dim: false,
  }))
  const copyListRows: ListRow[] = rows.map((r, i) => ({
    key: r.id,
    lead: r.root,
    title: `${r.label} · ${r.size}`,
    marks: [...(r.playing ? [{ text: "playing", cls: "now" }] : []), ...(r.viaRemux ? [{ text: "live stream", cls: "sug" }] : []), ...(r.unavailable ? [{ text: "unavailable", cls: "sug" }] : [])],
    current: r.playing,
    focused: z === "copies" && i === zs.row,
    dim: !r.switchable,
  }))
  const qualityRows: ListRow[] = qualities.map((q, i) => ({
    key: q,
    lead: qualityLabel(q),
    title: q === "orig" ? "The Copy as it is" : "Live stream, made as it plays",
    marks: q === quality ? [{ text: "playing", cls: "now" }] : [],
    current: q === quality,
    focused: z === "qualities" && i === zs.row,
    dim: false,
  }))

  return (
    <div class={`screen pl${showLyrics ? " lyrics" : ""}`}>
      <div class="pl-vid">
        <video key={gen} ref={vid} muted={muted()} crossOrigin={mediaCors()} playsInline preload="auto" />
        {phase !== "ready" && phase !== "loading" && (
          <div class="plmsg">{!video ? "This Video is not in the library." : phase === "busy" ? (ps.busy ?? REMUX_MESSAGE) : phase === "failed" && ps.failedCopy ? failedMessage(ps.failedCopy) : "Copy unavailable"}</div>
        )}
        {ps.reconnecting && phase === "loading" && <div class="plmsg">Lost the Library Server · retrying…</div>}
        {needsEnter && <div class="plmsg over">Press Enter to play</div>}
        {badge && <div class="pl-badge">{badge}</div>}
        {flash && (
          <div class="pl-flash" key={flash.n}>
            {flash.text}
          </div>
        )}

        <div class={`pl-top${topOn ? " on" : ""}${paused && !showLyrics ? " clk" : ""}`}>
          <div class="meta">
          <div class="t1">{video?.title ?? ""}</div>
          <div class="tagrow">
            {tags.map((tg, i) => (
              <span
                key={tg.label}
                class={`tag${tg.kind === "type" ? ` type-${tg.type}` : tg.kind === "song" ? " song" : ""}${tg.kind !== "type" && tg.suggested ? " sug" : ""}${z === "tags" && zs.tag === i ? " f" : ""}`}
                style={tg.kind === "artist" ? { "--c": `var(--t${artistSlot(tg.name)})` } : undefined}
              >
                {tg.kind === "song" ? (
                  <>
                    <SongMark />
                    {tg.name}
                  </>
                ) : (
                  tg.label
                )}
              </span>
            ))}
            {tagLine.map((x) => (
              <span key={x} class="info">
                {x}
              </span>
            ))}
          </div>
          <div class="from">{playingFromText(playingFrom, videoId, pl)}</div>
          </div>
          {paused && !showLyrics && <WallClock cls="on-vid" />}
          {z === "lyrics" && (
            <div class="lyrband">
              <b>{showLyrics ? "◂ Lyrics" : "Lyrics ▸"}</b>
              <span>{showLyrics ? ((lview?.versions.length ?? 0) > 1 ? "▸ next Version · ◂ hides them" : "◂ hides them") : (reason ?? "▸ shows them")}</span>
            </div>
          )}
          {z === "tags" && (
            <div class="lyrband">
              <span>◂ ▸ choose a tag · Enter opens its Videos</span>
            </div>
          )}
        </div>

        <div class={`pl-bar${osdOn ? " on" : ""}`}>
          <div class="row">
            <span class="chap">{chapterLine(chapters, shownT, duration)}</span>
            <span class="sp" />
            {next && <span class="nextup">{next}</span>}
          </div>
          <div class="tm">
            <span class="mono">{fmtClock(shownT)}</span>
            <div class="bar">
              {chapters.map((c) => (
                <i key={c.id} class="tick" style={{ left: `${pct(c.startS, duration)}%` }} />
              ))}
              {clSpan && <i class="loop" style={{ left: `${pct(clSpan.a, duration)}%`, width: `${pct(clSpan.b, duration) - pct(clSpan.a, duration)}%` }} />}
              {resumeMark != null && <i class="rmark" style={{ left: `${pct(resumeMark, duration)}%` }} title="Resume" />}
              <i class="fill" style={{ "--p": pct(t, duration) / 100 }} />
              {scrub && (
                <div class="scrub" style={{ "--p": pct(scrub.at, duration) / 100 }}>
                  <div class="pv">
                    {thumbStyle && <div class="thumb" style={thumbStyle} />}
                    <span class="mono">{fmtClock(scrub.at)}</span>
                  </div>
                  <i class="mk" />
                </div>
              )}
            </div>
            <span class="mono">{fmtClock(duration)}</span>
          </div>
          <div class="btns">
            {BUTTONS.map((b, i) => {
              const face =
                b === "shuffle" ? faces.shuffle
                : b === "repeat" ? faces.repeat
                : b === "quality" ? { text: `Quality · ${qualityLabel(quality)}`, on: quality !== "orig", disabled: qualities.length < 2 }
                : { text: "Copy", on: false, disabled: false }
              return (
                <span key={b} class={`pbtn${z === "buttons" && zs.button === i ? " f" : ""}${face.on ? " lit" : ""}${face.disabled ? " off" : ""}`}>
                  {b === "shuffle" ? SHUFFLE : b === "repeat" ? REPEAT : null}
                  {b === "copy" ? `Copy${copy ? ` · ${[copy.container, copy.height ? `${copy.height}p` : ""].filter(Boolean).join(" ")}` : ""}` : face.text}
                </span>
              )
            })}
          </div>
        </div>

        {z === "chapters" && <PlList title="Chapters" rows={chapterRows} focus={zs.row} />}
        {z === "copies" && <PlList title="Copies" rows={copyListRows} focus={zs.row} />}
        {z === "qualities" && <PlList title="Quality · this play only" rows={qualityRows} focus={zs.row} />}
      </div>
      {showLyrics && lview && (
        <LyricsColumn
          view={lview}
          poster={poster}
          strip={strip}
          durationS={stripDur}
          time={playhead}
          still={backdropStill(osdOn || scrub != null, z)}
          ctl={lyricsCtl}
          clock={paused}
        />
      )}
    </div>
  )
}

/** The title of the Playlist's next Entry (what "Next:" names in the last 20 s), skipping unavailable Videos. */
function nextEntryTitle(pl: Playlist, nav: Nav, playable: (id: string) => boolean): string | null {
  const m = nextEntry(pl, "end", playable)
  if (m.kind !== "move" && m.kind !== "restart") return null
  if (m.kind === "move" && m.pl.cursor <= pl.cursor) return null // Repeat list wrapping reshuffles only when it happens: nothing to name yet
  const e = current(m.pl)
  return e ? (nav.data.videos.find((v) => v.id === e.videoId)?.title ?? null) : null
}
