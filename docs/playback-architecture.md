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
  - `VideoPort` — only the element members the session touches: `src`, `currentTime`, `paused`, `error`, `readyState`, `duration`, `play()`, `pause()`, `load()`, `getAttribute("src")` and `removeAttribute("src")` (#268: is a source set; empty the element), and the events it listens to (`loadedmetadata`, `error`, and `play`/`pause` for the play state, #281). A real `<video>` satisfies it; tests use a fake that emits events on command. hls.js (web) vs native HLS (TV) stays on the Player's side of this port.
  - `PlaybackServer` — the server calls playback makes: refresh the Video, the Keyframe index, save the Resume position, Fallback readiness, Live-stream answers (including `503 busy`). One adapter per side, built on its own client (`src/web` same-origin `fetch`; `src/tv/data.ts` with the shell's base URL and headers). Two adapters make it a real seam; tests use an in-memory one.
  - `{ sleep, now }` — real timers by default; tests pass a manual clock so retry waits, the 3 s Keyframe poll and the 5 s Resume interval run instantly.
  - **Settings** — the per-side differences, named (below).
- **Reporting back**: `subscribe(listener)` delivers one state snapshot; `say(text)` (passed in) carries transient messages. No per-event callbacks.
- **Retry**: one policy, grown from `src/tv/playRetry.ts` (now `src/shared/playback/retry.ts`, #268). Until #281 it was configured per side; the owner ruled on 2026-11-29 (Map #265 drift table, rows 12–14) that both Players ride out an outage the same way, so it is one policy, `RETRY`, on both: the outage backoff (1.5, 3, 5, 8, 12, then every 15 s), four network retries, the one decode retry, and the web's drive-hiccup retry (a `503` for the file: two more tries 1.5 s apart). After an error both ask for the Copy's file; the TV also refreshes the Video (below).
- **Drift**: any other difference found between the Players is kept exactly, as a setting, and listed under **Drift found** in that ticket's PR for the owner to rule on later. A ticket changes behaviour only where the Map says so.
- **Out of scope**: Playlist control (an Entry ending, a Chapter Entry widening, next/previous) stays where it is; the Player tells the session what to play. Merging `src/web/data.ts` and `src/tv/data.ts`. Seeking (`seekTo`, the A-B and Chapter loops, `SeekThrottle`) stays in the Player and reads the Keyframe index from the session (`session.keyframes`).

### Interface

As shipped in #266–#271 (`src/shared/playback/session.ts`, `ports.ts`, `retry.ts`). The Players open a Video and pick Copies through the session; the session retries, prepares and fails over itself, and calls the Player back (`hooks.load`) to give the element a Copy. The Live stream lifecycle is in the session too: `pickQuality`, a Live stream started through the Player's `LiveElement`, busy, fall back to Original, dropped on every load, on losing the last Copy and on `close()`. #271 narrowed the interface to what a Player calls: `lose`, `keep`, `stop`, `begin`, `release`, `load`, `isCurrent` and the `wasPlaying`, `token`, `phase`, `copyId`, `quality` getters are no longer public (the session uses them inside; tests reach the same behaviour through `open`, `pickCopy`, `pickQuality`, `copiesChanged`, `retryHome`, element events, the fake server and the clock). `phase`, `copyId` and `quality` are read from `session.state`.

```ts
new PlaybackSession({ element?, server, clock?, settings, copies?: CopyRules, say?, hooks?, resume?: ResumeSource, knownResume? })

// opening and Copies (#268)
session.open(video, start: (copy | null) => { at, announce? }, play = true)  // the Preferred Copy, else "unavailable" at start(null).at
session.openCopy(copyId, at, play, { announce?, prepare? })  // a new load: Fallback waited out (web), then hooks.load
session.pickCopy(copyId)            // the user's pick: same place and play state, a failed Copy gets another chance
session.copiesChanged(video, play?) // the library moved: a Copy back after "unavailable" plays from `hold`; a lost one fails over
session.video = video               // reassigned by the Player each render (like hooks); open/copiesChanged/TV refresh set it too
session.say = (text, ms?) => …      // reassignable; a switch and a Copy back are said through it
// media errors: the session listens to the element's "error" and runs the retry policy (below); no call
// a lost Copy (Root unmounted, broken) fails over or stops by itself: lose/keep/stop are private since #271

// Live stream (#269)
session.pickQuality(q)              // the quality pick: same place and play state; a busy server is asked first and said
// the quality is in the snapshot (state.quality): Original on every play, never remembered, kept across Copies that offer it

// what the Players still call to drive a load or the screen (#271 kept these: a smaller call is not a mechanical change)
session.setElement(el)              // the element to play in; a replaced one's events stop counting (TV swaps it, Web Audio)
session.attach(target, token?)      // Copy at a position, called from hooks.load with the load's token; play/pause waits for the metadata; web passes `src` + `keyframes: "poll"` in the one call
session.setPending({ at, play, announce })  // TV: where the next metadata starts when a new element replaces the old (Web Audio chain failed)
session.show(phase)                 // TV: "unavailable" when the Video cannot be fetched at mount (no Video to open)

// Home Server Copies (#270, web: settings.home)
session.retryHome()                 // Retry on "homedown": ask again (`retrying`), load the same Copy at `hold` when it answers
// a Home Server Copy's error asks the Home Server first (PlaybackServer.home); the 30 s health check runs by itself while one plays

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
.state · .started · .pending · .keyframes · .failed   // synchronous reads (the snapshot has phase, copyId, quality, hold)

type AttachTarget = { copyId, at, play, announce?, src?, keyframes?: "poll" | number[] }  // "poll": 60 tries, 3 s apart

interface PlaybackState {
  phase: "loading" | "preparing" | "ready" | "busy" | "unavailable" | "failed" | "homedown"
  copyId: number | null       // the Copy loaded or being loaded (TV: null after the last Copy is lost, or while busy)
  shownId: number | null      // the Copy last begun, which the pickers mark; kept when the Copy is let go
  keyframes: number[] | null  // the Keyframe index once it arrived, or a Live stream's segment starts; null: exact seeks
  preparing: number | null    // a Fallback's progress (web), null while unknown; cleared on each load (#268)
  reconnecting: boolean       // a network or outage retry is under way (TV's "retrying…"); cleared at the metadata (#268)
  hold: number                // the place kept while nothing plays (unavailable, failed, homedown, busy) (#268)
  failedCopy: CopyDto | null  // "failed": the Copy that did not play (TV's codecs message) (#268)
  homeName: string | null    // the Home Server's name as it last answered (#270)
  retrying: boolean           // Retry on "homedown" is asking the Home Server (#270)
}

interface PlaybackHooks {     // the Player's duties, until what they serve moves in
  prime?(p)                   // at the metadata, before the start position: TV mutes, web sets volume, rate, aspect
  started?(p)                 // once "ready", before play(): time shown, TV's "Resuming at"
  playRefused?()              // play() refused: TV asks for Enter, web says "Press space to play"
  load?({ copyId, copy, at, play, announce, token, live, src })  // per-load duties, and a file: attach(…, src, token) unless `live` (the session starts the Live stream itself)
  emptied?()                  // no Copy left, before the element is emptied: web drops hls.js; both show paused
  refreshed?(video)           // TV: the Video the session fetched after an error
}

interface PlaybackServer {    // per side: src/web/playbackServer.ts, src/tv/playbackServer.ts
  keyframes(copyId); saveResume(write, leaving)
  video?(videoId)             // TV, after an error: refresh the Video
  fileStatus?(copyId)         // both, after an error (#281): web a one-byte Range GET, TV a HEAD (no preflight from the shell)
  copyInfo?(copyId); prepare?(copyId, { sleep, cancelled, onProgress })  // web: is the Fallback made (on a 503), and its wait
  live?(copyId, q): Promise<{ status: "ok" } | { status: "busy", holders } | { status: "refused", reason }>  // #269: web reads all three; TV only busy
  fileUrl?(copyId)            // web: a Copy's file URL (negative id: /home/…), handed to hooks.load as `src` (#270)
  home?(): Promise<{ connected, server }>  // web: the Home Server's health now; rejects when this machine's server does not answer
}

interface LiveElement {       // per side, the element side of a Live stream: src/web/playbackLive.ts (hls.js / native), src/tv/playbackLive.ts (src)
  start(el, copyId, q, at, onFatal): boolean   // false: this browser plays no Live stream
  stop()                                       // let go of hls.js; called before every load, on stop() and close()
}

interface CopyRules {         // per side: src/web/playbackCopies.ts, src/tv/playbackCopies.ts
  copies(video); best(video, skip); next(video, lostId, failed)   // ranking: web this Mac then the Home Server; TV pickPlayable
  needsLive?(c)                                                   // TV: a Copy its profile does not play as-is
}
// what a Copy switch says is shared since #281 (src/shared/playback/copyMessages.ts): switchingMessage, pickedMessage, backMessage, 3 s each
```

**`preparing` and TV's `remux` are two phases.** Web `preparing` is a Fallback being made, with progress, and moves on by itself. TV's `remux` was a Copy that needs a Live stream the server cannot make right now (busy), asked again on each library poll; it is `busy` now (a rename, same behaviour). The TV has no `preparing`: its server makes Fallbacks at scan time.

**Home Server Copies (#270).** With `settings.home` (web), an element error on a Copy with a negative id (a Live stream's failure too) asks the Home Server first (`PlaybackServer.home`, which is `api.pingHome`). The Copy changed meanwhile: dropped. Answering: the Copy itself is broken, so the retry policy goes on. Not answering (or this machine's own server not answering): a usable Copy on this Mac takes over at the same place and play state (`homeDropAction`, over `CopyRules.copies`, never a failed Copy); otherwise `holdHomeDown` writes Resume (the adapter queues it while the Home Server is away), stops, keeps the place, empties the element and shows `homedown`, with the Copy id kept. `retryHome()` asks again and loads that Copy at `hold` when it answers. The health check is a loop on the session's clock every `home.checkMs` (30 s) while the shown Copy is a Home Server Copy and the phase is not `homedown`; it starts over when either changes, ignores a failed ask, and ends at `close()`. Negative ids are routed to `/home/…` in the web adapter (`keyframes`, `fileUrl`, `live`, `fileStatus`, `copyInfo`, `prepare`) and `webLiveElement`; Resume naming a Home Server Copy stays `resumeNamesHomeCopy`. TV has no `home` setting: a negative id there is an ordinary Copy.

**Hooks, not reports.** The Map says no per-event callbacks for reporting; the hooks are not reports but element and screen duties that belong to pieces not moved yet (Audio settings, the Live stream, Home Server Copies, the OSD). #269–#271 shrink them. `quality` and `busy` (text) join `PlaybackState` with #269.

**Resume.** A write is skipped before `started`, after `stop()`, while `allowResume(false)`, and while the position on screen is another player's (adopted, until `produced()`). There is no cached "Resume on" flag: `started` already says whether a Copy plays. The position is stored with `storedResume` on both sides (finished within 30 s of the end is 0, two decimals); web used to post it raw, and the server's `recordResume` rounds either way. `PlaybackServer.saveResume(write, leaving)`: the web adapter sends a beacon when `leaving` and a keepalive `fetch` otherwise; the TV adapter's `writes.resume` is a keepalive fetch either way. `leave()` writes before it closes, because `close()` drops the element. `lose` and `pickCopy` write before they stop or reload.

**Load token.** Every load begins in `openCopy` (before any Fallback wait) and the `load` hook attaches under that token. The old Copy keeps playing on web while a Fallback is prepared: the session's `begin` (private) does not touch `started` or the element.

**Retry and failover (#268, one policy since #281).** The session listens to the element's `error` (through `setElement`, so a replaced TV element no longer counts). With a source set, it takes the position and play state (once `started`, the play state as the user or the session last set it, else the pending ones), lets a Home Server Copy go its own way first (below: for a negative id the drop and hold win), then asks why and runs `onPlayError` (`src/shared/playback/retry.ts`, `RETRY`), the same on both Players:

- **Asking why**, with what the adapter offers. Both ask for the file (`fileStatus`); the TV also refreshes the Video (`video`); web, on a 503, asks the Copy's info (`prepareFallbacks`). Nothing answering is an outage. A Copy no longer Available or Missing in the refreshed Video, or a file not served (a 404: deleted before the library noticed), is a Copy gone. The TV used to ask the Video only, so a file deleted under the play reloaded the same Copy for ever (each reload reached its metadata from Chromium's media cache and reset the counters); found in the #281 smoke run.
- **No answer**: retry the same Copy with the outage backoff (1.5, 3, 5, 8, 12, then every 15 s), `reconnecting` ("Lost the Library Server · retrying…" on both), for as long as it takes.
- **A 503 for the file** (web): the Fallback not made: load again through prepare. Made: the drive hiccuping, two more tries 1.5 s apart, then lose as failed. No `reconnecting`.
- **The Copy gone**: lose it (fail over, else "Copy unavailable").
- **A network or aborted error** with the server answering: four retries with the same backoff, `reconnecting`, then "Copy unavailable" (not failed: it plays again when the library says it is back).
- **Anything else**: one retry after 1.5 s, then "failed" (the codecs message).
- **Counters.** The network, outage and 503 retries count in a row and start over when a load reaches its metadata; the decode retry is spent once per Copy for the session's life (one Player visit).

**The play state across an error (#281).** Chrome marks the element paused around a fatal error (the #281 smoke run saw the Browser pane's Chromium fire `error`, then a `pause` with the error set; the ticket reported it paused before `error`), so `!el.paused` read at the error could say "paused" and the next Copy (or the recovered one) loaded paused. Both orders are pinned by tests. The session keeps the play state from the element's `play` and `pause` events instead (a `pause` that arrives with the error already set is ignored; a refused `play()` counts as paused) and reads it wherever it carries a play on: a media error, a lost Copy, a Live stream failing, a Home Server drop, `pickCopy` and `pickQuality`. A Copy lost before its metadata plays as its load was going to.

Every answer is checked against the load token taken at the error: a newer load, `stop()` or `close()` drops it, as does the retry's sleep (the injected clock). `lose` writes Resume, fails over to `CopyRules.next` at the same place and play state, else stops, keeps the place (`hold`), empties the element and shows "failed" or "unavailable".

### What moves, ticket by ticket

| Ticket | Web Player | TV Player |
|---|---|---|
| #266 core | load token, `attach`, `loadCopy`, `fetchKeyframes` | load token, `attach`, `fetchKeyframes` |
| #267 Resume (done) | `writeResume`, leave/hidden beacon, `resumeOn`, `adoptResume` | `writeResume`, `adoptTo`, `resumeAllowed` check |
| #268 failover (done) | `onMediaError`, `lose`, `pickCopy`, `prepare`, `loadCopy`, open, the library-poll effect | `onError` (`playRetry.ts`), `lose`, `pickCopy`, open, the library-poll effect (but `busy`) |
| #269 Live stream (done) | `pickQuality`, `onLiveError`, `dropLive`, the Live half of `attach` and `mediaError` (now `session.pickQuality`, `LiveElement`) | `pickQuality`, the Live half of `attach` (now the session); the library effect still rechecks `busy` |
| #270 Home Server (done) | `homeDropped`, `holdHomeDown`, `retryHome`, the health check, the Home half of `mediaError`, negative-id routing (now `session.retryHome`, `settings.home`, `PlaybackServer.home`/`fileUrl`) | — |

#271 (done): dead refs and an unused import left by the moves removed from both Players, the interface narrowed (above), the smoke of both Players run and recorded on the issue, and the **Drift found** lists of #274–#279 gathered on the Map for the owner.

Stays in the Players: keys and controls, OSD, panels, seeking and loops, Playlist control, Studio playback, screenshots, Audio settings, views counted.

### Settings known so far

| Setting | Web | TV |
|---|---|---|
| Fallbacks (`prepareFallbacks`) | waited out, `preparing`; after an error a 503 for the file asks whether the Fallback is made | never (made at scan time); a 503 is a drive hiccup |
| Asked after an error (`PlaybackServer`) | the file (one-byte Range GET) | the Video, and the file (HEAD) |
| A Copy back after "unavailable" (`copiesChanged(video, play?)`) | plays as the last load did | plays if not paused or the pending play said so (the TV passes it) |
| Copy ranking (`CopyRules`) | this Mac's usable Copies, then the Home Server's (`preferredCopies`, `bestCopy`/`nextCopy`) | `pickPlayable`: as-is before Live stream, local first |
| Home Server Copies (`home`) | on: negative Copy ids, routed to `/home/…` by the adapter (`fileUrl`, `keyframes`, `live`, …); the Home Server asked after an error (`PlaybackServer.home`); a health check every 30 s (`home.checkMs`) | off |
| Home Server Copy in a Resume write (`resumeNamesHomeCopy`) | `copyId: null` | names the Copy (TV has no Home Server Copies yet) |
| Leaving the page | `sendBeacon` | the keepalive `fetch` every TV write uses |
| Copy id on `stop()` (`releaseCopyOnStop`) | kept: Retry on "Home Server unreachable" reloads it | let go: a late error or Resume write names no Copy |
| Live stream needed at Original (`CopyRules.needsLive`) | never | a Copy the TV profile does not play as-is |
| Server named in the busy message (`live.serverName`) | "This Mac" / "The Home Server" | the server's name when the TV knows it (the shell's server, else the `name` of `/api/health`), else "The server" |
| Busy at a load, Copy needs the stream | n/a | `busy` phase, no Copy playing, asked again once per library poll (`copiesChanged`, a new Video) |
| At the metadata (`hooks`) | volume, muted and rate from the Audio prefs, aspect; a refused play says "Press space to play" | muted per pref; says "Resuming at"; a refused play asks for Enter |

Tickets add rows as they find drift.

**Made the same by #281** (the owner's ruling on the Map #265 drift table, 2026-11-29), so no longer settings:

| Was | Now, on both Players |
|---|---|
| Retry (`retry`: `WEB_RETRY` / `TV_RETRY`), rows 12–14 | one policy, `RETRY`: the outage backoff with "Lost the Library Server · retrying…", four network retries ending as "Copy unavailable", one decode retry ending as "failed", and web's 503 path kept (Fallback not made: prepare; a drive hiccup: two more tries). The counters in a row start over at each metadata (web's 503 tries used to last the Player's life); the decode retry is once per Copy per visit. A Home Server Copy's drop and hold (#279) still come first |
| The play state at an error (bug) | taken from the `play`/`pause` events, not `el.paused` (Chrome marks it paused first): a failover or a recovered outage plays on |
| A lost Copy on a library poll (`loseOnlyWhenReady`), row 16 | lost in any phase but unavailable/failed (the TV used to wait for `ready`) |
| Message wording (`CopyRules.switching/picked/back`), row 19 | the desktop's: "Switching to local Copy · mp4 · 1080p" ("Home Server" for one of its Copies), "Copy: mp4 · 1080p", "Copy available again · mp4 · 1080p"; 3 s each (`src/shared/playback/copyMessages.ts`) |


**Made the same by #282** (same ruling), so no longer settings:

| Was | Now, on both Players |
|---|---|
| Live stream asked at a load (`live.probeOnLoad`), rows 21, 26 | asked at every load of a Live stream: a busy server is said and, with a picked quality, the Copy plays at Original ("… is busy streaming to …: back to Original") |
| Live stream failing mid-play (`live.fallsBackToOriginal`), row 22 | said ("The 720p Live stream stopped: back to Original") and plays on at Original from the same place, unless the Copy plays only as a Live stream (`CopyRules.needsLive`): that keeps the retry policy and the pick |
| Busy wording and duration (`live.busyMs`), row 24 | "{server} is busy streaming to …", 5 s (`LIVE_MESSAGE_MS`); only the name differs (above) |
| Quality pick before the metadata (`live.pickPlaysBeforeStart`), row 25 | follows the pending load: where it was going to play, paused stays paused |
| A refused stream at a pick, row 28 | "720p is not available: why" (the TV adapter now answers `refused` with the server's reason) |
| TV re-asking a busy server at request rate (bug) | once per library poll: the session re-asks in `copiesChanged` only for a Video it has not seen (the Player's effect no longer does it) |

### Testing

Every behaviour moved gets a `bun test` case through the session's interface (`test/playbackSession.test.ts`, `playbackResume.test.ts`, `playbackFailover.test.ts`; the pure retry policy in `playbackRetry.test.ts`): fake `VideoPort`, in-memory `PlaybackServer`, manual clock, all in `test/helpers/playback.ts`. The Players themselves stay untested by `bun test` (no DOM library); each ticket smoke-tests both, muted, in the Browser pane, and the owner checks the real Samsung TV once at the end (the HITL step of #271). Tests reach the session through its public interface only (`open`, `openCopy`, `pickCopy`, `pickQuality`, `copiesChanged`, `retryHome`, `attach`, element events, the fake server and clock); what is private (`lose`, `stop`, `begin`, `load`, …) is covered by driving those calls.
