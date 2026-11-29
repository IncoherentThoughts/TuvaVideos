# Playback architecture

Decided in [issue #10](https://github.com/IncoherentThoughts/TuvaVideos/issues/10), building on the research in #3 and #2, and ratified with the rules below in [issue #14](https://github.com/IncoherentThoughts/TuvaVideos/issues/14) (why not mpv: [ADR-0002](adr/0002-browser-video-element-not-mpv.md)). The prototype that settled it lives on branch `prototype/player` (`docs/prototypes/player.prototype.mjs` + `player.prototype.html`; `node docs/prototypes/player.prototype.mjs` → http://localhost:4412).

## Verdict

- **Plain `<video src>` against a Range-capable localhost server.** No MediaSource, no mpv IPC, no transcoding for Chromium-native codecs. Key seeks land in 28–170 ms on everything up to 1080p30, external Root included; 1080p60 VP9 is the only sticky case (~0.3–0.6 s) and is tolerable.
- **Keyframe seeks** (2026-10-13, replacing the scrub throttle): a per-Copy keyframe index (one ffprobe pass over the packets, lazily on first play or by `bun run index-keyframes`) lets the bar and the plain arrows snap to the nearest keyframe, one decoded frame instead of a ~5 s GOP; Shift-arrows, frame steps, Chapters, `?t=` and Resume stay exact. A drag seeks nothing until release (the strip frame shows on the stage meanwhile); held keys are throttled, one seek in flight. Spec §4.1.
- **Fallbacks are one-time cached files, never a pipe.** ffprobe at scan time decides: audio codec outside {aac, opus, vorbis, mp3, flac} → `-c:v copy -c:a aac` into the cache at scan time (≈19× realtime, 35 s for an 11-min file); missing duration / no Cues → `-c copy -cues_to_front 1` (mkv/webm) or `-movflags +faststart` (mp4), pairing the `.f251` audio sibling when present, lazily on first play (<1 s). The research found the no-Cues case in yt-dlp `.fNNN` partials, but the scan skips those (spec §2.3, §3.4), so the remux arises only for a normally named file with no duration; none in the 2026-10-10 library needed it.
- **Availability** of a Root is a 1-byte read of a known Copy, not a directory listing (exFAT over FSKit returned EIO on `readdir` while reads worked).
- **Per-Copy metadata to store from ffprobe**: codecs, duration, resolution, `r_frame_rate` (frame step and frame numbers need it).

## Player behaviour

- **Keyboard capture rule**: keys are handled only while the player container has focus. No native `<video controls>` (the element would swallow space, arrows, m, f). Bare keys only; never ⌘/⌃/⌥ chords. `preventDefault` on every handled key. `/` moves focus to search, `Esc` moves it back to the player. Nothing in the binding list is swallowed by Chromium; Brave has no bare-key shortcuts outside text fields.
- **Bindings** (mpv, with two deliberate departures): space/p pause · ←→ ±5 s · ↑↓ ±60 s · ⇧ arrows exact ±1/±5 s · , . frame step (reports the frame number) · [ ] speed **±0.1 additive** (mpv's ×0.9/×1.1 never returns to 1.0) · { } 0.5× / 2× · ⌫ 1.0× · 9/0 volume **±5** (mpv's ±2 is too fine) · m mute · f fullscreen · l A-B loop (A, B, off; a complete loop persists per Video across sessions) · ! @ and PgUp/PgDn chapter prev/next · < > prev/next Video · s screenshot · o / O OSD flash / always.
- **Visuals**: the video box takes the Copy's own aspect ratio (no fixed 16:9 pillarbox); a poster frame from ~10% in shows before first play; hovering the bar shows a frame from the scrub strip and the timestamp above the pointer; chapter cards use the same strip frames. Volume is an icon, the frame number sits beside the time while paused.
- **Screenshots** are PNGs named `<title> @ <seconds>s.png` written to `~/Desktop`. Not settable in v1; there is no settings table.
- The lyrics drawer tabs between State and Lyrics in the prototype; the real drawer is Lyrics only.

## Playback rules (issue #14)

- **Preferred Copy**: local Root first, then `playback = native`, then larger resolution, then smaller size (#13). The player shows which Copy is playing and offers a picker that switches Copy for this play only, at the same timestamp; nothing is persisted.
- **Fallback not ready**: a Copy whose Fallback has not been made yet (the Root was unmounted during the scan, or the queue is behind) starts its ffmpeg job on demand; the player shows "preparing" with progress and starts playback when the file lands. One ffmpeg queue, one job at a time, play requests go to the front; scan-time jobs fill the rest.
- **Root unmounts mid-playback**: switch to the next Copy in the Preferred-Copy ranking that is Available, at the same timestamp; with none, overlay "Copy unavailable" and keep the Resume position.
- **Resume position**: written every 5 s while playing and on pause, seek, Copy switch and leaving the page. Reopen at it without asking; a position within 30 s of the end counts as finished and reopens at 0.
- **Playing from**: `<` `>` step through the list the Video was opened from (grid as filtered and sorted, Favorites, search results), captured as a snapshot when the player opens; library order when opened by URL.
- **Chapter keys without Chapters**: no-op with an OSD "no chapters".
- **Opening a Video autoplays**; the poster shows until the first frame.
- **`f` fullscreens the player container**, so the OSD and chapter strip stay and the drawer hides.
- **Process shape**: Range streaming, the JSON API and the static UI come from the one Bun process on one port.

## Playback session

Decided 2026-11-29 in the grilling for [Map #265](https://github.com/IncoherentThoughts/TuvaVideos/issues/265). Glossary: **Playback session** in `CONTEXT.md`.

**Why.** The two Players (`src/web/Player.tsx`, `src/tv/Player.tsx`) each carry their own copy of the sequencing that keeps a Video playing — the load token, attaching a Copy at a position, the Keyframe index poll, retry and Copy failover, the Live stream lifecycle, Resume writes — and the copies have drifted. Only leaf rules are shared (`src/shared/resume.ts`, `seekThrottle.ts`, `playerMath.ts`). No test reaches the sequencing, because it lives inside components. The Playback session moves it into one module both Players use, tested through its interface.

### Decisions

- **Shape**: a plain TypeScript class in `src/shared/playback/`, created once per Player, holding what the Players keep in `R.current` today for playback. Not a React hook: it tests in `bun test` with no renderer.
- **Ports** (what the session is given):
  - `VideoPort` — only the element members the session touches: `src`, `currentTime`, `paused`, `error`, `readyState`, `duration`, `play()`, `pause()`, `load()`, and the events it listens to. A real `<video>` satisfies it; tests use a fake that emits events on command. hls.js (web) vs native HLS (TV) stays on the Player's side of this port.
  - `PlaybackServer` — the server calls playback makes: refresh the Video, the Keyframe index, save the Resume position, Fallback readiness, Live-stream answers (including `503 busy`). One adapter per side, built on its own client (`src/web` same-origin `fetch`; `src/tv/data.ts` with the shell's base URL and headers). Two adapters make it a real seam; tests use an in-memory one.
  - `{ sleep, now }` — real timers by default; tests pass a manual clock so retry waits, the 3 s Keyframe poll and the 5 s Resume interval run instantly.
  - **Settings** — the per-side differences, named (below).
- **Reporting back**: `subscribe(listener)` delivers one state snapshot; `say(text)` (passed in) carries transient messages. No per-event callbacks.
- **Retry**: one policy, grown from `src/tv/playRetry.ts`, configured per side: TV keeps the outage backoff (1.5, 3, 5, 8, 12, then every 15 s) and the one decode retry; web keeps its drive-hiccup retry (on a `503` for the file, two more tries 1.5 s apart). Web's observable behaviour does not change.
- **Drift**: any other difference found between the Players is kept exactly, as a setting, and listed under **Drift found** in that ticket's PR for the owner to rule on later. A ticket changes behaviour only where the Map says so.
- **Out of scope**: Playlist control (an Entry ending, a Chapter Entry widening, next/previous) stays where it is; the Player tells the session what to play. Merging `src/web/data.ts` and `src/tv/data.ts`. Seeking (`seekTo`, the A-B and Chapter loops, `SeekThrottle`) stays in the Player and reads the Keyframe index from the session (`session.keyframes`).

### Interface

As shipped in #266 and #267 (`src/shared/playback/session.ts`, `ports.ts`). The calls are the low-level steps the Players still sequence themselves; `open`, `pickCopy`, `pickQuality` arrive with #268 and #269 on top of them, and the Resume calls arrived with #267.

```ts
new PlaybackSession({ element?, server, clock?, settings, say?, hooks?, resume?: ResumeSource, knownResume? })

session.setElement(el)              // the element to play in; a replaced one's events stop counting (TV swaps it, Web Audio)
session.begin(copyId): token        // a new load: bump the token, name the Copy, phase "loading"
session.attach(target, token?)      // Copy at a position; play/pause waits for the metadata. No token: begins one
session.load(token, { src?, keyframes? })  // source and Keyframe index for the attached Copy; no-op on a stale token
session.setPending({ at, play, announce })  // where the next metadata starts (a retry, a new element)
session.stop()                      // nothing plays: token bumped, not started; TV also lets go of the Copy id
session.release()                   // let go of the Copy id only (TV: a busy Live stream)
session.show(phase)                 // a phase the session does not drive yet
session.close()                     // leaving: token bumped, element events and subscribers dropped
session.leave()                     // leaving with a Resume write (keepalive), then close()

// Resume (#267): spec 4.3 / TV spec 2.5
session.resume = { videoId, duration(), fallbackPosition() }  // set by the Player each render (like hooks)
session.writeResume(leaving?)       // now: pause, seek, Copy switch, hidden/pagehide (leaving = survive the unload)
session.tickResume()                // the Player's tick: one write per 5 s while playing
session.restartResumeClock()        // paused or ended: the next play starts a fresh interval
session.allowResume(bool)           // false inside a Playlist (spec 4.8); the Player tells, Playlist control stays there
session.produced()                  // this player played or its user seeked: its position is its own again
session.followResume(stored): number | null  // another player moved it while paused: where to seek, else null (TV-8)
session.setKnown(resumeS)           // the position as last read from the server
session.subscribe((s: PlaybackState) => void): () => void
session.isCurrent(token) · .started · .pending · .copyId · .keyframes · .phase · .state   // synchronous reads

type AttachTarget = { copyId, at, play, announce?, src?, keyframes?: "poll" | number[] }  // "poll": 60 tries, 3 s apart

interface PlaybackState {
  phase: "loading" | "preparing" | "ready" | "busy" | "unavailable" | "failed" | "homedown"
  copyId: number | null       // the Copy loaded or being loaded (TV: null after stop/release)
  shownId: number | null      // the Copy last begun, which the pickers mark; kept through stop/release
  keyframes: number[] | null  // the Keyframe index once it arrived, or a Live stream's segment starts; null: exact seeks
}

interface PlaybackHooks {     // the Player's duties at a Copy's metadata, until what they serve moves in
  prime?(p)                   // before the start position: TV mutes, web sets volume, rate, aspect
  started?(p)                 // once "ready", before play(): counters, time shown, TV's "Resuming at"
  playRefused?()              // play() refused: TV asks for Enter, web says "Press space to play"
}
```

**`preparing` and TV's `remux` are two phases.** Web `preparing` is a Fallback being made, with progress, and moves on by itself. TV's `remux` was a Copy that needs a Live stream the server cannot make right now (busy), asked again on each library poll; it is `busy` now (a rename, same behaviour). The TV has no `preparing`: its server makes Fallbacks at scan time.

**Hooks, not reports.** The Map says no per-event callbacks for reporting; the three hooks are not reports but element and screen duties at the metadata that belong to pieces not moved yet (Audio settings, retry counters, the OSD). #268 and #271 shrink them. `quality`, `preparing` (progress), `reconnecting` and `busy` (text) join `PlaybackState` with #268–#269, which move what sets them; until then the Players keep them.

**Resume.** A write is skipped before `started`, after `stop()`, while `allowResume(false)`, and while the position on screen is another player's (adopted, until `produced()`). There is no cached "Resume on" flag: `started` already says whether a Copy plays. The position is stored with `storedResume` on both sides (finished within 30 s of the end is 0, two decimals); web used to post it raw, and the server's `recordResume` rounds either way. `PlaybackServer.saveResume(write, leaving)`: the web adapter sends a beacon when `leaving` and a keepalive `fetch` otherwise; the TV adapter's `writes.resume` is a keepalive fetch either way. `leave()` writes before it closes, because `close()` drops the element.

**Load token.** Web begins a load in `loadCopy` (before waiting out a Fallback) and attaches under that token; TV begins in `attach`. The old Copy keeps playing on web while a Fallback is prepared: `begin` does not touch `started` or the element.

### What moves, ticket by ticket

| Ticket | Web Player | TV Player |
|---|---|---|
| #266 core | load token, `attach`, `loadCopy`, `fetchKeyframes` | load token, `attach`, `fetchKeyframes` |
| #267 Resume (done) | `writeResume`, leave/hidden beacon, `resumeOn`, `adoptResume` | `writeResume`, `adoptTo`, `resumeAllowed` check |
| #268 failover | `onMediaError`, `lose`, `pickCopy`, `prepare` | `onError` (`playRetry.ts`), `lose`, `pickCopy` |
| #269 Live stream | `pickQuality`, `onLiveError`, `dropLive` | `pickQuality`, live paths |
| #270 Home Server | `homeDropped`, `holdHomeDown`, `retryHome`, negative-id routing | — |

Stays in the Players: keys and controls, OSD, panels, seeking and loops, Playlist control, Studio playback, screenshots, Audio settings, views counted.

### Settings known so far

| Setting | Web | TV |
|---|---|---|
| Retry | drive hiccup: two more tries 1.5 s apart on `503` | outage backoff, one decode retry |
| Home Server Copies | on (negative Copy ids, routed to `/home/…`) | off |
| Home Server Copy in a Resume write (`resumeNamesHomeCopy`) | `copyId: null` | names the Copy (TV has no Home Server Copies yet) |
| Leaving the page | `sendBeacon` | the keepalive `fetch` every TV write uses |
| Message wording | "This Mac" / "The Home Server" | TV's own strings |
| Copy id on `stop()` (`releaseCopyOnStop`) | kept: Retry on "Home Server unreachable" reloads it | let go: a late error or Resume write names no Copy |
| At the metadata (`hooks`) | volume, muted and rate from the Audio prefs, aspect; a refused play says "Press space to play" | muted per pref; resets the retry counters, says "Resuming at"; a refused play asks for Enter |

Tickets add rows as they find drift.

### Testing

Every behaviour moved gets a `bun test` case through the session's interface (`test/playbackSession.test.ts`): fake `VideoPort`, in-memory `PlaybackServer`, manual clock, all in `test/helpers/playback.ts`. The Players themselves stay untested by `bun test` (no DOM library); each ticket smoke-tests both, muted, in the Browser pane, and the owner checks the real Samsung TV once at the end (#271).
