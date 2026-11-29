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
- **Out of scope**: Playlist control (an Entry ending, a Chapter Entry widening, next/previous) stays where it is; the Player tells the session what to play. Merging `src/web/data.ts` and `src/tv/data.ts`. Seeking (`seekTo`, the A-B and Chapter loops, `SeekThrottle`) stays in the Player and reads the Keyframe index from the snapshot.

### Interface sketch

A starting point for #266, which settles the details and amends this section.

```ts
new PlaybackSession({ element: VideoPort, server: PlaybackServer, clock?: { sleep, now }, say, settings })

session.open(video: VideoDto, at: number, play: boolean)  // pick the Preferred Copy and load it
session.pickCopy(copyId: number)                          // this play only, same position
session.pickQuality(q: LiveQuality)                       // Original or a Live stream quality
session.close()                                           // write Resume, drop a Live stream, stop timers
session.subscribe((s: PlaybackState) => void): () => void

interface PlaybackState {
  phase: "loading" | "preparing" | "ready" | "unavailable" | "failed" | "homedown"
  copyId: number | null
  quality: LiveQuality
  preparing: number | null        // Fallback progress
  reconnecting: boolean
  busy: string | null             // the server's Live streams are taken
  keyframes: number[] | null      // the playing Copy's Keyframe index, null for a Live stream
}
```

The phases are the union of today's web (`preparing`, `homedown`) and TV (`remux`) phases; #266 decides whether TV's `remux` is `preparing`.

### What moves, ticket by ticket

| Ticket | Web Player | TV Player |
|---|---|---|
| #266 core | load token, `attach`, `loadCopy`, `fetchKeyframes` | load token, `attach`, `fetchKeyframes` |
| #267 Resume | `writeResume`, leave/hidden beacon, `resumeOn` | `writeResume`, `adoptTo`, `resumeAllowed` check |
| #268 failover | `onMediaError`, `lose`, `pickCopy`, `prepare` | `onError` (`playRetry.ts`), `lose`, `pickCopy` |
| #269 Live stream | `pickQuality`, `onLiveError`, `dropLive` | `pickQuality`, live paths |
| #270 Home Server | `homeDropped`, `holdHomeDown`, `retryHome`, negative-id routing | — |

Stays in the Players: keys and controls, OSD, panels, seeking and loops, Playlist control, Studio playback, screenshots, Audio settings, views counted.

### Settings known so far

| Setting | Web | TV |
|---|---|---|
| Retry | drive hiccup: two more tries 1.5 s apart on `503` | outage backoff, one decode retry |
| Home Server Copies | on (negative Copy ids, routed to `/home/…`) | off |
| Home Server Copy in a Resume write | `copyId: null` | — |
| Message wording | "This Mac" / "The Home Server" | TV's own strings |

Tickets add rows as they find drift.

### Testing

Every behaviour moved gets a `bun test` case through the session's interface: fake `VideoPort`, in-memory `PlaybackServer`, manual clock. The Players themselves stay untested by `bun test` (no DOM library); each ticket smoke-tests both, muted, in the Browser pane, and the owner checks the real Samsung TV once at the end (#271).
