# TuvaVideos TV specification

Assembled 2026-10-16 in [issue #53](https://github.com/IncoherentThoughts/TuvaVideos/issues/53) from every closed ticket on [map #43](https://github.com/IncoherentThoughts/TuvaVideos/issues/43), with the map's open items decided in the same grilling. Normative for the TV build tickets (§9). Vocabulary: `CONTEXT.md` (the **TV** section and Playback profile, Live remux, Approved TV, Playlist). The v1 spec (`docs/spec.md`) is the baseline: everything not said here is as the browser app does it, and the TV reads the same library through the same handlers.

Sources folded in: [#47](https://github.com/IncoherentThoughts/TuvaVideos/issues/47) Tizen facts ([research/tizen-2026-r85h.md](research/tizen-2026-r85h.md)), [#44](https://github.com/IncoherentThoughts/TuvaVideos/issues/44) the Plex sample ([research/plex-sample.md](research/plex-sample.md)), [#45](https://github.com/IncoherentThoughts/TuvaVideos/issues/45) how Plex decides ([research/plex-decision.md](research/plex-decision.md)), [#46](https://github.com/IncoherentThoughts/TuvaVideos/issues/46) how Plex stays instant ([research/plex-low-lag.md](research/plex-low-lag.md)), [#52](https://github.com/IncoherentThoughts/TuvaVideos/issues/52) playback strategy, [#48](https://github.com/IncoherentThoughts/TuvaVideos/issues/48) hello-world on the TV (branch `task/hello-world-tv`, `tv/hello-world/`), [#49](https://github.com/IncoherentThoughts/TuvaVideos/issues/49) Library Server scope and security ([ADR 0004](adr/0004-tv-server-on-the-home-network.md)), [#50](https://github.com/IncoherentThoughts/TuvaVideos/issues/50) home and navigation and [#51](https://github.com/IncoherentThoughts/TuvaVideos/issues/51) Player (prototype `tv/home-prototype/`, branches `prototype/tv-home` and `prototype/tv-player`; home variant B "Rails" and Player variant B "Overlay" won, A and C stay there as rejected).

---

## 1. Product, constraints and TV facts

A sideloaded app on the living-room TV (the Samsung set below; the same shell also installs on LG webOS, §4.5, and Google TV, §4.6) that browses and plays the library with the remote, fed by a **Library Server** the user switches on in the browser app. The TV is read-only: it writes Resume positions and view counts and nothing else.

### Standing constraints

- The TV app is **read-only**: no editing (Chapters, headers, Artists, Songs, lyrics, merges), no Studio playback, no Rescan, no screenshots, no Favorites starring, no deleting.
- **Home network only.** The Library Server listens on the LAN behind a per-request IP allowlist (ADR 0004 supersedes the v1 "`localhost` only, no auth" rule for the Library Server alone). Nothing is reachable from outside the home network and the app still never touches the internet.
- The **localhost app is unchanged**: same port, same binding, same behaviour. The Library Server is a second listener in the same process over the same database and scan.
- The Library Server is **off at every launch** and only runs while the user has turned it on.
- The TV **never creates cached files** on the Mac (64 GB free on a 93 % full disk): conversion for the TV is live or not at all.
- One person, one library: the TV and the browser share one Resume position per Video, last writer wins.
- Under the sharing spec ([sharing-spec.md](sharing-spec.md) §7.6) the Library Server reads the Local copy as a Member through the same handle; its video lists exclude Not on this machine Videos and keep Unmounted ones as today. Nothing else here changes.
- Themes stay in the browser. The TV UI wears the default tokens of `docs/design-direction.md`.

### The TV (facts from #47 and #48)

| Fact | Value |
|---|---|
| Set | Samsung **MRN85R85HAFXZA**, 2026 85" Micro RGB R85H, model group 26TV_PREMIUM2 |
| OS and engine | Tizen 10.0, Chromium M130; the TV accepts OS upgrades (2023+ sets) |
| App canvas | **1920×1080 at device pixel ratio 1**, upscaled by the TV to its 3840×2160 panel |
| Network | TV at 192.168.4.56 (sdb port 26101), Mac at 192.168.4.83 on the same Wi-Fi (a DFS channel); DUID `MTCNLIPDV7U3W` |
| Tooling | Tizen Studio 6.1 at `~/tizen-studio` (installed headless through the installer's CLI entry point), Samsung Certificate Extension 2.0.75, TV Extensions 10.0; the Tizen CLI 2.5.25 runs under Rosetta |
| Certificate | profile `TuvaVideos` (Samsung › TV › Public) in `~/SamsungCertificate/TuvaVideos/`, registered in `~/tizen-studio-data/profile/profiles.xml`; **author and distributor certificates both expire 2027-10-14** |
| Playback | every codec combination in the library direct-plays in `<video src>`, 4K VP9 and AV1 included; first frame 0.3–0.8 s, a seek plays again after ~0.3 s at 1080p and ~1.2 s at 4K over Wi-Fi; the TV sends Range requests (`bytes=0-`, `bytes=32768-`, a range near the end for the index, then one per seek) |
| Keys | arrows, Enter and Back arrive unregistered; media and colour keys need `tizen.tvinputdevice.registerKey` and the `tv.inputdevice` privilege; the colour keys live in the remote's **123 panel**, which is awkward, so nothing frequent sits only on a colour key (§8) |
| Survives | Developer Mode off and a restart; Developer Mode itself had to be re-enabled after a power cycle |
| Quirks | `requestVideoFrameCallback` fires for the first frame only; Certificate Manager holds the sdb session (quit it before `sdb connect`); the dmg's GUI installer cannot run headless |

The Mac is an M1 with no hardware AV1 decode; the app's ffmpeg is the native arm64 Homebrew build (`findBin` in `src/server/config.ts`, since 2026-10-13).

---

## 2. Library Server

Decided in #49 and written as [ADR 0004](adr/0004-tv-server-on-the-home-network.md); this section is the normative form.

### 2.1 Listener

- A second `Bun.serve` in the same process, port **4401** (`TUVA_TV_PORT` overrides it, for tests only), bound to **all IPv4 interfaces**, `idleTimeout` as the localhost listener's. It shares the database, the Scanner, the Thumbnail pool, the Fallback queue and the keyframe index: nothing is duplicated.
- Started by the **TV button** in the browser's top bar; **off at every launch**. Turning it on binds the port and logs the Mac's LAN addresses; the first time, macOS's firewall asks whether `bun` may accept incoming connections (and again after each Bun upgrade).
- **Off is a hard stop**: the listener closes, open streams and any Live remux are cut, in-flight ffmpeg for a Live remux is killed. The TV shows "Library Server turned off" over its paused frame (§4.3) and the last saved Resume position stands.
- The browser's localhost listener on 4400 is untouched; a passive server (another port on the default data dir, spec §3.2) never starts a Library Server.

### 2.2 Approved TVs and the allowlist

- Every request's **source IP** is checked. `GET /api/health` answers anyone with `{ app: "TuvaVideos Library Server" }` and nothing else, so the TV app can find the Mac (§4.2).
- Any other **listed** route from an unknown IP gets **403** with `{ error: "approve" }`; the TV shows "Approve this TV on the Mac" (a route not on the §2.3 list is a **404** for everyone, strangers included, and raises no prompt). The browser's top bar raises **"Allow TV at ‹IP›? Allow / Deny"**.
- **Allow** adds an **Approved TV** (`approved_tv(ip, model, approved_at, last_seen_at)`, since migration 0025 `approved_device`, home-server-spec §3, a new migration) that persists across launches. A DHCP change costs one more click. **Deny** silences that IP until the Library Server is next turned on (in memory only).
- The TV identifies itself with a `X-Tuva-TV: <model>` header (the shell sets it from `webapis.productinfo` when available, else the user agent), stored as the Approved TV's model and shown in the indicator.
- No token, no pairing code: on a single-user home network, inheriting the TV's address is the only threat and it costs one click to notice.

### 2.3 Routes

A **fixed list reusing the localhost handlers**; anything not on it is a **404**, never a passthrough. The list is the security boundary and is extended deliberately.

| To anyone | `GET /api/health` |
|---|---|
| **Reads** (Approved TVs) | `/api/videos`, `/api/videos/:id`, `/api/videos/:id/chapters`, `/api/videos/:id/audio`, `/api/audio-presets`, `/api/artists`, `/api/songs`, `/api/songs/:uuid`, `/api/favorites`, `/api/search`, `/api/copies/:id`, `/api/copies/:id/keyframes`, `/copy/:id`, `/thumbs/:id/{poster,strip}.webp` |
| **Writes** (Approved TVs) | `POST /api/videos/:id/resume`, `POST /api/videos/:id/view` |
| **Send to TV** (§12) | `GET /api/tv/next` (Approved TVs only, 403 to a Mac); `GET /api/tvs`, `POST /api/tvs/:ip/play` (Approved Macs only). All three are answered by the Library Server itself |
| **TV-only** | the TV UI files (`/`, `/tv.js`, `/tv.css`, `/olchey.svg`, §4.1) and the Live remux streams (`/live/:copyId/index.m3u8`, `/live/:copyId/seg*.ts`, §3.4) |

Never exposed: Studio, Rescan, Roots, scan progress, every PATCH/PUT/DELETE, merges, screenshots, loop, reveal, choose-file, relocate, `/copy/:id/pcm`, quit, favorites toggling, audio preset writes.

**Who is answered (as built, #344).**

- A request with the Origin `null` or `file://` is for a TV only. From an address approved as `kind = 'mac'`, or one Tailscale would approve as a Mac on sight, it is a 403 with no CORS headers on every route, health, live, the UI files and the preflight included, before any handler runs; nothing is stored for it, and no prompt is raised. A Mac's companion (no Origin) and the listener's own page at `/` (its own Origin) are served.
- The TV shells stay as they are: Tizen sends no Origin; LG and Google TV send `null` or `file://`, the health request with no header of its own, then `HEAD /api/videos` with `X-Tuva-TV`, preflighted.
- Before Allow, `GET /api/health` with a `null` or `file://` Origin answers only `app`, `name` and `home`, what discovery reads; `drive` and `version` come once the address is approved.

`/api/videos` for the TV carries the same shape as for the browser plus, per Copy, the TV **Playback profile** decision (§3.1) so the TV app never computes playability itself.

### 2.4 Indicator and menu

The top bar's TV button shows one of:

| State | Text |
|---|---|
| off | **TV** |
| on, nobody talking | **TV on · ‹Mac IP›:4401** |
| approval pending | **Allow TV at ‹IP›? Allow / Deny** |
| on, an Approved TV made a request in the last 60 s | **TV · ‹model› · playing ‹title›** (title of the Video whose `/copy` or `/live` stream was last requested; "browsing" when none) |

Its menu: **Turn off**; **This Mac, for the TV**: every LAN address with the port, the last number highlighted, and a line saying what to press on the TV's number pad if it asks (§4.2); **Waiting for approval**: every pending TV with Allow and Deny (the top bar raises only the first); and the **Approved TVs** with a Remove per row (removing one puts its next request back through the prompt). The menu opens by itself when the Library Server is turned on, so pairing is done from the Mac: start the TV app, read the address here if it asks, click Allow. Nothing is approved without that click (the approval rules of §2.2 and §2.6 are unchanged).

### 2.5 Writes

- **Resume**: the same rule as the browser (`src/shared/resume.ts`): written every 5 s while playing and on pause, seek, Copy switch and leaving the Player; within 30 s of the end stores 0. One `resume_s` per Video shared by both players, last writer wins, no conflict handling.
- **View**: one `POST /api/videos/:id/view` the first time playback starts on a Player visit, as the browser does.
- Playing inside a Playlist writes no Resume (spec §4.8); views are still counted.
- **A player sitting paused follows the other one**: when the position stored for the open Video moves by more than a second and this player has not written in the last 4 s, the browser Player (its 3 s poll) and the TV Player (its 10 s poll) seek there and flash "Resume moved to m:ss by another player" (`adoptResume` in `src/shared/resume.ts`). Without it, a browser tab left paused on a Video kept its old position and wrote it back over the TV's on the next play or when leaving.

### 2.6 Browser hardening

*(added after docs/audit/01-security.md, SEC-1, SEC-4, SEC-6)* The allowlist decides by source IP, so these keep a web page from borrowing an Approved TV's access (`src/server/tv.ts`):

- **This machine is never a TV.** Approve refuses 127.0.0.0/8, `::1` and the Mac's own LAN addresses (422), such a request raises no prompt, and an `approved_tv` row for one is listed (so it can be Removed) but not served. `TUVA_TV_LOOPBACK=1` (tests and desktop development only) lifts this, so `http://127.0.0.1:4401/` and the shell served from `127.0.0.1` (tv/shell/README.md) still work.
- **CORS for the TV app only.** `Access-Control-Allow-Origin: *` (and the preflight, for `GET, HEAD, POST` and `x-tuva-tv, content-type, range`) is sent only when the request has no Origin (Tizen, a same-origin page) or the LG and Google TV shells' `file://` Origin (`null`), which is for TVs only (§2.3); `TUVA_TV_LOOPBACK=1` adds `http://127.0.0.1:*` and `http://localhost:*`. Any other http(s) Origin, except the listener's own (`/` in a desktop browser), gets a 403 and no CORS headers. A Host that is a name rather than an address (DNS rebinding) is a 403.
- **No file paths.** Answers to the TV leave out each Copy's `path` (the absolute path on the Mac); the TV plays `url`.

---

## 3. Playback

Decided in #52 from #45, #46 and #47, confirmed on the TV by #48.

### 3.1 Playback profile

- A **Playback profile** is the containers, codecs and limits one player plays as-is. There are two: **browser** (today's `decidePlayback` rule: audio in {aac, opus, vorbis, mp3, flac} and a known duration) and **TV**. A third, for Google TV, is judged per request instead of stored (§4.6).
- Profiles are **data**, keyed by **file extension** (ffprobe and Plex report webm as mkv, so the container name cannot express the WebM row), with per-codec limits on **pixels or the long edge**, never a literal height (portrait 1080×1920 must pass). Each profile carries a **version**.
- The **TV profile follows Jellyfin's Tizen rules**, confirmed by #48 on this set:

  | Extension | Video | Audio | Limits |
  |---|---|---|---|
  | mkv, mp4, mov, m4v | h264, hevc, vp9, av1 | aac, ac3, eac3, opus, vorbis, mp3 | long edge ≤ 4096, ≤ 60 fps for h264, ≤ 120 fps for hevc/av1, 10-bit allowed |
  | webm | vp9, av1 | opus, vorbis | as above |

  Notes from the build (#97): the table gives no fps limit for vp9, so the profile uses 60 (as h264); the limit is skipped when ffprobe's `r_frame_rate` is above 240 (a time base, not a rate); 10-bit needs no rule because the profile allows it and the stored facts carry no pixel format. A video `copy` decision covers every reason the video is not played as-is (unlisted extension or codec, long edge or fps over the limit); the Live remux can only fix the container. **Superseded by #243 (home-server-spec 7.1, profile version 2):** video `copy` now means only the container is wrong and the video is h264 or hevc within the limits (it can go into the Live stream's TS segments as it is); an unplayable or unknown codec, or a long edge or frame rate over the limit, is video `transcode`.

  Everything in the 2026-10-11 census direct-plays (the E-AC3 mkv included). A combination that fails on the TV later is fixed by editing this table and bumping the version, never by re-encoding video.
- A **pure decision** `(copyFacts, profile) → { video: directplay | copy | transcode, audio: directplay | copy | transcode, reason }` in `src/shared/`, shaped like Plex's. Video `transcode` means the Live stream re-encodes the video (ADR 0012, home-server-spec 7.1; before #243 it was never produced); audio `transcode` means AAC.
- **When**: every Copy is judged against every profile **once, at scan time**, stored per Copy (`copy.tv_playback` and `copy.tv_profile_version`, migration), and judged again when a profile's version changes. The judging reads only the facts already stored (no re-probe), so it is cheap: it runs at the end of every scan (new and changed Copies have their result cleared when their row is written) and **at every startup**, which also fills the column after its migration and re-judges rows made under an older version at once (the build does not wait for a scan, as this section first said). Nothing is decided at play time except the order of §3.2, which is derived from the stored result and the Fallback file. `bun run index-keyframes`-style ahead-of-time runs are not needed.

### 3.2 Order on the TV

For the Preferred Copy (spec §4.2: local Root first, then one that plays as-is under the TV profile, then larger resolution, then smaller size), the TV plays:

1. the Copy's **own file** through `/copy/:id` when the TV profile plays it;
2. else its **existing Fallback** (browser-made, at most one per Copy) when the TV profile plays that;
3. else a **Live remux** (§3.4).

The TV never asks the Fallback queue to make anything, so background Fallback and Thumbnail jobs never run for it.

### 3.3 Direct play

- Plain `<video src="http://‹mac›:4401/copy/:id">`, Range streaming exactly as on localhost. 4K plays in the same element; AVPlay is not used. HDR, 10-bit and 60 fps play as-is: no tone-mapping, no frame-rate conversion.
- **Seeks** snap to the keyframe index as the browser's do (spec §4.1): the TV fetches `/api/copies/:id/keyframes` once (202 while it is being built, the seek stays exact meanwhile) and lands 0.15 s past the nearest keyframe for the plain arrows; Chapters, Resume and the Copy switch stay exact.
- `requestVideoFrameCallback` fires only for the first frame on Tizen; the TV app uses `timeupdate` for everything after.

### 3.4 Live remux

Specified here, built last and deferrable (§9): no Copy in the library needs it today, since the one E-AC3 Copy already has an audio Fallback the TV plays. It exists for future files and for a profile change.

- An **HLS stream made on the fly** at `/live/:copyId/index.m3u8`: `-c:v copy`, audio copied or converted to AAC, `-noaccurate_seek`, `-ss <t>` before `-i`, about **10 s segments** cut at source keyframes, a **full-length VOD playlist up front** (`ceil(duration/10)` entries, a segment request blocks until the segment exists), encode about **60 s ahead** of the last request then pause the encoder, prune segments more than 300 s behind, and on a request outside the produced range **kill and restart** at `-ss` with the matching start number. Shape from Plex's copy mode (#46): about 100× realtime, 0.3 s to start or seek.
- **One at a time**: a new Live remux stops the previous one. It **bypasses the single ffmpeg queue** and the Thumbnail pool's gate, so nothing in the background delays the TV. It uses the arm64 ffmpeg.
- **Leaves nothing cached**: segments live in a temp dir that is deleted when the stream stops, the Library Server turns off, or the process exits.
- HLS through native `<video>` on Tizen is capped at 1080p (MSE is FHD-only); acceptable for the exception, another reason 4K stays on direct play.
- Built in #243 as the **Live stream** (home-server-spec 7, ADR 0012), which also re-encodes and allows two at a time, one per device. The TV Player plays such a Copy at `/live/:copyId/index.m3u8?q=orig` automatically (its Copy list marks it "live stream" and it is switchable); a busy server is shown as "The server is busy streaming to ‹devices›". #244 added the **Quality** button to the Player's button row (Shuffle, Repeat, Copy, Quality): Original (default on every play) or a smaller Live stream at `?q=1080|720|480` below the Copy's short edge, for this play only (home-server-spec 7.1).

---

## 4. Shell, discovery and install

### 4.1 The shell

- The installed app is a **thin signed shell** (`tv/shell/`, `.wgt`): `config.xml` with `<content src="index.html"/>`, the `internet` and `tv.inputdevice` privileges, `<access origin="*" subdomains="true"/>` (a Tizen access origin cannot be `http://*`; the address is only known at run time, so the discovery below is the restriction in practice), a permissive CSP meta tag as jellyfin-tizen ships, `webapis.js` injected, the olchey icon at 512×423 (the knot centred on a full-bleed `#1f1e1d` fill, no rounded tile) and app id `TuvaVideos.TuvaTV`.
- At launch it finds the Library Server (§4.2), then loads the UI **live from it**: `index.html` fetches `/tv.js` and `/tv.css` from the Library Server and runs them, so UI updates ship with the Mac code and only the shell needs the certificate. Tizen APIs stay available because the page is packaged, not hosted.
- The shell stays on screen ("Starting TuvaVideos…", Back opens the connection chooser) until the UI has run: `/tv.js` loaded, ran without throwing and drew into `#tv`, or called `window.tuvaTv.ready()` (the UI calls it after its first render; older shells lack it, so the UI guards the call). A load error, a parse or boot error, or nothing drawn within 20 s shows **"The TV app could not start"** with Enter to try again and Back to the connection chooser, never a black screen with dead keys (audit TV-4). On an engine older than Chrome 94 it also names the TV's version and the minimum.
- **Minimum engine: Chromium 94**, so `config.xml` sets `required_version="7.0"` (Tizen 7.0, 2023 sets; LG has no install gate, the minimum there is webOS 23). The UI bundle cannot be lowered (`Bun.build` has no syntax target): its script uses `?.`, `??` and `??=` (Chromium 85) and its stylesheet `inset` and `aspect-ratio` (Chromium 88); `color-mix` tints (Chromium 111) only fade out on older engines. The shell itself is plain ES2020 without `inset`, so its screens draw on older engines too.
- The shell registers the media keys (MediaPlayPause, MediaPlay, MediaPause, MediaRewind, MediaFastForward, MediaTrackPrevious, MediaTrackNext), the four colour keys, ChannelUp/Down, Info and the digits 0–9 (the typed-address field needs them) with `registerKeyBatch` (Exit, long Back, stays unregistered and the system handles it), and maps every key through one table (§8) that the UI code shares.
- The UI is **Preact in `src/tv/`**, sharing `src/shared/` (resume, playingFrom, playlist, fold, filters, libraryView, playerMath, stripGeometry, the last imported from `src/server/stripGeometry.ts` where it lives) and bundled by `TvBundle` in `src/server/web.ts` at start next to the browser bundle, served as `/tv.js` and `/tv.css`; `/` on the TV listener is a page that loads both, so the UI also runs in a desktop browser at `http://127.0.0.1:4401/` when the app is started with `TUVA_TV_LOOPBACK=1` (§2.6; no `window.tuvaTv`: the base is the page origin and the Player is muted; `?mute=1` mutes in the shell too, `?play=<videoId>&t=<seconds>` opens that Video once the library has loaded, desktop only). The throwaway prototype in `tv/home-prototype/` and the hello-world in `tv/hello-world/` stay as history and are not shipped.

### 4.2 Discovery

In order, each step with a 2 s timeout:

1. the **last address** the shell stored (`localStorage`), `GET http://‹addr›:4401/api/health`;
2. a **sweep of the TV's own /24** on 4401 (the TV's address from `webapis.network`, else the last address's subnet), 32 requests in flight at a time;
3. **typed**: the shell shows a numeric field for the Mac's address with an **on-screen number pad** under it (1–9, dot, 0, delete, then Connect), walked with the arrows and pressed with Enter, since newer remotes hide their digits behind a 123 panel; the remote's digits type too and Back deletes. The field is pre-filled with the TV's subnet (a bare `83` means `192.168.4.83`), so only the last number is typed; it says the Mac's TV button shows the address (§2.4). **The first time nothing answers after a launch, the field opens by itself** with the pad focused, so no Enter or remote menu is needed; Back on the empty field returns to the looking screen, which offers the field again with Enter (§4.3) and does not reopen it by itself. The sequence keeps retrying every 5 s **also while the field is open**: a Library Server switched on meanwhile, or a sweep that succeeds on a later round, takes the screen without anything typed. Any state other than looking (Approve, ready, turned off) replaces the field.

**Superseded by docs/home-server-spec.md §4.2 (#245):** steps 1 and 2 run together and every answer is collected; one answer connects, several show a server picker. The health answer must contain "TuvaVideos TV Server" (the wire string, unchanged); the server connected to is stored. The shell then requests `/api/videos`; a 403 shows "Approve this TV on the Mac" and retries every 3 s until the user clicks Allow.

### 4.3 Offline states

- No server found: **"Looking for TuvaVideos on the Mac…"** with the step it is on; retries the whole sequence every 5 s; the first time nothing answers the typed field opens by itself (§4.2); Enter opens it again; Back exits the app.
- **Connection chooser (2026-11-29):** Back from any failed or stuck connection (the TV app could not start, Starting…, Approve this TV, ‹name› stopped answering) never exits: it opens **"Choose a connection"**, the picker listing every server that answers (the Home Server too, nothing connects by itself, even with one or no answers), then **Type an address** and **Look again**. Back on an empty typed field returns to the picker it came from; Back on the picker exits. Once `/tv.js` has loaded the shell sets a one-shot `tuva.tv.choose` and reloads into the chooser; before that it opens in place. The UI reaches it with `window.tuvaTv.connections()`.
- Server answers but cannot serve the library (health `drive: "unmounted"`, or the library fails to load): the UI shows **"Server drive not connected"** / **"Could not load the library"** with **Try again**, **Another connection** and **Exit**; Back is Another connection. On a shell without `connections()` Another connection lists the other servers from `servers()` and switches with `switchTo()`.
- The UI did not start (§4.1): **"The TV app could not start"** with the reason; Enter reloads the shell, Back opens the connection chooser.
- Server stops mid-session (health stops answering twice in a row, 5 s apart; the shell watches it after every success and the UI may call `window.tuvaTv.restart()` on a 403 or a dead stream): the shell shows **"‹name› stopped answering"** (home-server-spec §4.2; "The Library Server" when the server sends no name) over the paused frame or the current screen, keeps the last Resume write, and offers Enter to look again (back to the discovery screen: sweep, then the picker when several answer) or Back to the connection chooser.
- Denied (a 403 after an earlier success, or Remove in the menu): the same "Approve this TV on the Mac" screen.

### 4.4 Install and update

- `bun run tv-install` (`scripts/tv-install.ts`): `sdb connect ‹tv›` → `tizen build-web` → `tizen package -t wgt -s TuvaVideos` → `tizen install -n TuvaTV.wgt -t ‹target›` → `tizen run`. `tizen install-permit` runs once per certificate. Installing a newer version uninstalls the previous one. TV and target names come from `tv/shell/tv.json` (ip, target, duid), not from the code.
- **UI changes need no reinstall**: the shell loads the UI from the Library Server at every launch. Only changes under `tv/shell/` do (the 2026-11 audit fixes to discovery, the boot error screen and `required_version` are such a change).
- **Certificate renewal is a yearly chore, not automated** (it needs a Samsung account sign-in in Certificate Manager): the shell's README carries the checklist (quit Certificate Manager before `sdb connect`, Developer Mode on with the Mac's IP, Apps › App Settings › 12345, re-create the distributor certificate with the DUID, `install-permit`, reinstall). The expiry date **2027-10-14** is recorded there. A major Tizen upgrade may wipe sideloaded apps: reinstall after one. No in-app warning.

### 4.5 LG webOS (added after the build, 2026-10-22)

The spec above targets the Samsung R85H. The same shell also runs on an **LG webOS** TV in Developer Mode; the UI, the routes, the approval and the playback rules are the same. The TV Playback profile (§3.1) was confirmed on the Samsung set only; an LG set's codec support is untested against it.

- **Package**: `tv/shell/appinfo.json` (app id `local.tuvavideos.tuvatv`, `icon-80.png` / `icon-130.png`, `disableBackHistoryAPI` so Back arrives as key 461) beside the Tizen `config.xml`; one shell folder serves both.
- **Install**: `bun run lg-install [device]` (`scripts/lg-install.ts`, default device `lgtv`) runs `ares-package` → `ares-install` → `ares-launch` with the webOS CLI (`@webos-tools/cli`, installed with npm under `~/.webos-cli`). The one-time Developer Mode and `ares-setup-device` steps are in `tv/shell/README.md` ("Install on an LG TV"). LG's Developer Mode lasts 50 hours and is extended from its app on the TV.
- **Differences in the shell**: no key registration (LG sends the keys unregistered; where a code differs, such as Back 461, it is the `alt` code in `src/tv/keys.ts`); the TV's own address for the /24 sweep (§4.2) comes from `luna://com.palm.connectionmanager/getStatus` instead of `webapis.network` (`tv/shell/shell.js`).
- **CORS**: the webOS app runs from `file://` and sends `X-Tuva-TV`, so its requests are preflighted; the Library Server answers CORS on every TV route (`src/server/tv.ts`). Access is still decided by the TV's IP and the allowlist (§2.2).

### 4.6 Google TV (added after the build, 2026-12-29)

The same shell and UI also run on a **Google TV** as a sideloaded Android app ([#312](https://github.com/IncoherentThoughts/TuvaVideos/issues/312)). Tested in an Android 14 emulator (#317) and on a Sony BRAVIA XR-65A80CL, Android 12, WebView 159 (#318).

- **Package**: `tv/android/` (package `local.tuvavideos.tuvatv`), one full-screen WebView on `file:///android_asset/index.html`, the shell's own files copied into the APK. The page is 1920 CSS pixels wide whatever the TV's density. Its Origin is `null`, as on LG (§2.6).
- **Install**: `bun run gtv-install <tv-ip>` (`scripts/gtv-install.ts`) builds with the Android SDK's own tools (no Gradle), signs, then `adb connect`, `install`, `am start`. Setup and the signing key: `tv/android/README.md`. UI changes need no reinstall.
- **Bridge**: `window.TuvaAndroid` has `ip()`, `model()`, `exit()` and `keepScreenOn(on)`; the shell and `src/tv/screenSaver.ts` use it when it is there.
- **Keys**: the app turns every remote key into a `keydown`/`keyup` with the §8 code, so the key table has no Android column. Back never closes the app by itself: the page calls `exit()`.
- **Playback profile**: `GOOGLE_TV_PROFILE` (§3.1), picked by the server when the device's stored model starts with `Google TV`, and judged per request (`copy.tv_playback` stays the Samsung/LG result). Measured on the Sony: mkv with h264, vp9 or av1 and aac or opus; mp4, m4v and mov with the same video and aac, mp3 or opus; webm as above. E-AC3 played silent. Everything else is a Live stream, made of h264 with AAC or MP3 only.
- **Live streams** play through hls.js (bundled in `/tv.js`), not the WebView's own HLS.
- **Audio settings**: the `<video>` asks with CORS on Google TV only. Without it Web Audio plays a direct-played Copy as silence, because the page is `file://`.
- **Hidden** (Home, another app): the Player pauses, and is still there on return.
- **Starting** (`fastStart`, Google TV only): the shell asks the last address and the servers the last whole sweep found (`tuva.tv.seen`), and connects as soon as the last address is the only one that answers. Otherwise the sweep starts 0.8 s later as on the other TVs; the Home Server still wins and several servers still get the picker. A minute into the session a slow sweep (4 at a time) looks for new servers, so a new Home Server takes over at the next start. Not a wide sweep: asking all 254 addresses at once took 2 s, but the ARP broadcasts slowed everything loaded after it on 2.4 GHz. The access check is a `HEAD`, and the Library Server gzips `/tv.js`, `/tv.css` and JSON for every TV. On the Sony, launch to a usable Home went from 23 s to about 3 s.
- **4K** needs more than 2.4 GHz Wi-Fi gave the Sony (14 to 19 Mbps, against files of 18 to 23): it stalls there, and Quality 1080p is the way round. VP9 at 4K60 also decoded only about 43 frames a second.
- **Known limits**: 10-bit h264 is copied into a Live stream but does not play in the WebView (the stored facts carry no pixel format; the library had none on 2026-12-29). On a remote with only arrows, OK and Back, three Player actions have no route: lyrics past the first page (Channel), the lyrics script (Blue), and previous/next Video (track keys).

---

## 5. Home and navigation

Verdict of #50 (variant B "Rails"); the prototype's `tv/home-prototype/variants.ts` is the reference for geometry.

### 5.1 Home

- **Rails**, in order: **Favorites**, **Library** (most watched: sort by view count; the browser app's Library filter and sort live in its URL, which the TV cannot read, so they are not carried over, #99), **Artists**, then **Continue watching** (Videos with a Resume position, most recent first), **Recently added**, **Concerts**, **Songs with lyrics**. Each rail shows its first 24 tiles and ends in a **See all** tile that opens the full grid for that rail (§5.3). An empty rail is not shown. The Artists rail and grid list Artists with Videos, most Videos first; the Songs-with-lyrics rail lists Songs with a lyrics Version, most performed first.
- **Header**: **Search** and **Random** (plays a random available Video, as the browser's `r`).
- A **card** is the browser's: poster with the duration in the corner, a Resume progress line when one exists, the favorite star; title; Type and Artist tags. A **Song tile** (Songs with lyrics, Songs grid) shows the poster of its newest Video, the name with its English name dimmed, counts.
- **Focus** is neutral, as in the browser since its 2026-11 audit pass: an inset 3 px ring in `--fg` with the `--bg2` fill around the whole card, and a bright `--fg` fill on tiles, buttons, chips and list rows; no scale, no glow. The ochre accent is kept for what is playing (progress, the current Chapter, Shuffle or Repeat on) and an active filter chip. The focused rail scrolls its row; the focused card is kept in view with a margin.

### 5.2 Side pane

- **Back** on the home, or **Left** at the start of a rail, slides in a Netflix-style pane from the left: **Library** (with filter chips under it: Type, Favorites, Sort, direction; Enter cycles a chip; the chips are held in memory for the session and are the same ones the Library grid shows in its chip row), **Favorites**, **Artists**, **Songs**, **Search**, **Random**, **Shuffle** (starts a whole-library Playlist, §6.7), and at the bottom **Server: ‹name›** (home-server-spec §4.2: Enter lists the Library Servers a fresh sweep finds, picking another reloads the shell onto it; hidden on shells older than #245). Each of the first four opens a full grid in the main area.
- **Right** closes the pane back to the grid or rails; **Back** inside the pane opened over the home **exits the app** (Samsung remotes have no Menu key; Back is the convention); opened over a grid (Left at the first column) it only closes. Back from a grid that was opened from the pane reopens the pane on the same item.

### 5.3 Grids

- Six-column poster grids for Library (as filtered by the chips), Favorites, Artists, Songs, a Song's Videos, an Artist's Videos, and each rail's See all (search results are the list on the Search screen, §7, with a Shuffle row first). Windowed like the browser's grid.
- The first tile of every Video grid is **Shuffle** (§6.7): it starts a shuffled Playlist of the grid as filtered.
- **Favorites** mixes **Video tiles and Chapter tiles**: a Chapter tile shows the parent Video's strip frame at the Chapter's time, the Chapter title over the Video's title dimmed, and opens the Video at the Chapter; order is the order starred, as in the browser.
- **A Song anywhere** (search result, Song tile, the Song tag in the Player) opens the grid of its Videos, Chapters included; it never autoplays. An Artist tile opens the grid of their Videos.
- **Back** from a grid returns to where it was opened from (rails, pane, search results, Player).
- **Focus survives a reload**: the library is read again after the Player, which can reorder a grid (Most watched, Continue watching) and move the focused tile out of the rendered window; the grid puts focus back on the same Video wherever it moved (scrolling to it), else on the tile now at the old index, and the next key acts from there.
- **Up** from the top row reaches the header (Search, Random) or the grid's chip row when it has one.

### 5.4 Playing from

Opening a Video from a rail, grid or search snapshots that list as **Playing from** (spec §4.4); `< >` (MediaTrackPrevious/Next) step through it. Random and a URL-less open use library order.

---

## 6. Player

Verdict of #51 (Player variant B "Overlay", reshaped) plus the control decisions of #53. The prototype's `tv/home-prototype/player.ts` and `styles.css` (the `pB-*` rules) are the reference for geometry, the backdrop and the timings.

### 6.1 Layout

- The **whole video stays visible**, letterboxed in the left column at the Copy's aspect ratio. When lyrics are shown, a **standalone lyrics column** stands on the right; it is not an overlay on the video.
- **Lyrics column width**: sized to its longest line measured unwrapped, between **720 and 1060 px**; past 900 px the type shrinks first (**44 px down to 34 px**) and only then does the column widen, so lines wrap only beyond both limits. The video column takes the rest.
- Shown **only when the current Chapter's (else the Video's) Song has lyrics**: one Script at a time, no line numbers, no current line (no timings exist), the lines paged by **Channel ▲▼**, "page n of m" at the foot. The lyrics follow the Chapter the playhead is in. The title (Song, a "local" pill beside it for a local Song, the English name under it) and the Version pills head the column, opening on the Chapter's Version else the first. **Right in the lyrics zone with the column shown, or Red, steps to the next Version** (wrapping; the choice holds for that Song until the Player closes). The video's right edge fades into the column's ground and the backdrop fades in from it, so the seam is a gradient, not a line.
- **Wall clock**: the time of day, 12-hour ("9:47 pm"), shown **only while the Video is paused**, at the title's size (`--fs-lg`). With the lyrics column shown it sits at the right end of the column's title row, in the secondary grey; without the column it sits at the top right of the video in a dark box like the title's. There is never more than one. It repaints on the minute (`src/tv/osd.ts` `wallClock`, `WallClock` in `src/tv/PlayerParts.tsx`).
- **Type size at 3 m**: 44 px with 10 to 12 lines visible is the starting value; **tuned on the real TV** in the Player build ticket's HITL step, and the result written back here. The size is one CSS variable, **`--lyr-size`** (default `44px`, with the shrink floor **`--lyr-size-min`**, `34px`), at the top of `src/tv/styles.css`: change it there and restart the server (it builds the bundle at start); the column measures its longest line at that size and does the shrinking and widening itself (`src/tv/lyrics.ts` `fitLyrics`). The pages break between whole lines, never through one.

### 6.2 Column backdrop

Orbs of colour flowing over a dark ground, loosely following what is on screen (`src/tv/glow.ts`, `src/tv/hues.ts`):

- **Source**: the Video's scrub strip (one image, up to 100 frames across the whole Video), drawn once into a canvas of 12×12 cells a frame; without a strip (or on a tainted canvas) the poster, as one frame. No frame is ever shown, only colours.
- **Six orbs, one per region of the frame** (three across, two down): each takes its region's chroma-weighted mean (vivid mid-light cells count most, grey, black and white barely), so the colours move continuously with the picture and nothing is ranked or swapped. The ground is the frame's mean, very dark.
- **Continuous in time**: the colours at the playhead are the frames around it blended with Gaussian weights (σ = 20 s, or 0.7 of a slice when slices are longer), re-blended every 0.5 s; the shown colours ease towards them with a **6 s time constant** every frame, so playing, scrubbing and seeking never cut, and a far seek rolls over in about 15 s. Reopening the column on the same Video picks up the colours it last showed.
- **Styling**: each orb keeps its region's hue (fanned a few degrees per orb so a scene in one colour still glows in neighbouring ones), saturation pushed to at least 60 % (a grey region stays grey), lightness 40 to 60 % following the picture's.
- **Cost**: the orbs are radial gradients drawn with screen blending into a **90×120 canvas at about 30 fps** (every second refresh at 60 Hz, counted in refreshes so the frames stay evenly spaced), stretched over the column by the stylesheet: a few thousand pixels a frame, no blur filter, no read-back of the video. The backdrop **holds still** (`Glow.pause()` leaves the last frame; `resume()` carries on from the colours shown) while the OSD is up or any zone but the video is focused (a list, the scrub bar): `still = osdOn || zone !== "video"`, so no canvas frame competes with the OSD, a list or a key press for the TV's GPU. The vignette, tint and left-edge fade are drawn into the same canvas (`drawShade`), and the column is **two composited layers**: the canvas, and the foreground (the text), each rasterized once; the column is `contain: strict`, so nothing over the video re-lays-out or repaints it (#287 left the three overlay layers, which kept Down → Down slow with lyrics shown even paused). `LyricsColumn` is memoized and reads the playhead through a stable function, so neither a key press nor playing re-renders it.
- then a light vignette and a dark tint gradient, both in the canvas. No grain: a noise tile at normal blend read as a grey film over the column on the TV, and the overlay blend it replaced is what kept the column slow (#287, #293).

The text shadow stays tight (`0 1px 2px`): a wide one on dense 44 px text veils the backdrop. The strip and poster are loaded with `crossorigin` so the canvas sample works from the Library Server's origin; the Library Server sends `Access-Control-Allow-Origin` for `/thumbs`.

### 6.3 Zones and keys

The Player has one base zone and four reachable ones. **Back** cancels a scrub preview first (no seek), then closes the open zone, and leaves the Player last (back to where the Video was opened from).

| From the video (base) | |
|---|---|
| Left / Right | move the **scrub preview** (below) −/+ **10 s**; kept pressing (separate presses, each within a second of the last) **four presses on each rung, then 30, 60 and 120 s**, the step shown large in the middle of the video; **holding** the key scrubs one step per 250 ms, the step growing with time held as YouTube's TV app does: **10 s, 20 s after 1.5 s, 30 s after 3 s, 60 s after 5 s** (40, 80, 120, 240 s per second; a 5 s hold moves about 7 minutes), or the rung the presses before it reached if that is larger; letting go starts the tiers over; MediaRewind / MediaFastForward 60 s, held at the same pace |
| Enter / MediaPlayPause | pause and play; **Enter while a scrub preview is up commits it at once** (no toggle) |
| Up | **lyrics zone** (§6.4) |
| Down | **button row** under the scrub bar (§6.5) |
| Channel ▲▼ | page the lyrics |
| `<` `>` (MediaTrackPrevious / Next) | step Playing from, or the Playlist when one is active |
| Yellow / Blue / Red | lyrics on and off / cycle Script / next Version (also reachable without the 123 panel, below) |

**Scrub preview (since #288).** Left/Right, held arrows and MediaRewind/FastForward never seek while they step, the way YouTube's TV app scrubs: they move a preview time (`src/tv/scrubPreview.ts`; steps, press ramp and hold tiers as above, the step badge still shows). The first step starts from the playhead, later steps from the preview, and the preview stays inside the Video. The video keeps playing (or stays paused) where it is and the OSD stays awake. The bar shows a preview marker at the preview time with the strip frame at that time above it (§3.5, ~320 px wide, the CSS-sprite approach of the Chapter tiles) and the preview clock under it; the left clock and the Chapter line show the preview time and its Chapter. A Video with no strip shows the marker and the clock only. **One** seek commits the preview `SCRUB_COMMIT_MS` (700 ms, tuned on the TV) after the last step: keyframe-snapped from where the preview started (so a small scrub still moves), unthrottled; none when the preview is back where it started. **Enter** in the video commits at once; **Back** in any zone cancels it. A Chapter jump, Resume, a Copy switch or a Playlist move drops a preview and seeks exactly as before; loading a Copy drops it too. A Live stream Copy previews the same way (its keyframes are the segment starts). The strip image is fetched as the Player opens, so the first scrub shows a thumbnail at once. Lyrics, the Song under the playhead, the bar's fill and the backdrop follow the committed time, not the preview (the backdrop holds still while a preview is up). Since no key seeks while stepping, every seek is unthrottled. A key's auto-repeat is told from a press by `KeyboardEvent.repeat`, or by a second keydown with no keyup in between (`src/tv/input.ts`, for a remote that does not set `repeat`); only presses count towards the press ramp, and a hold grows by time held, not by repeats counted (audit TV-3: counting repeats as presses threw a 1.5 s hold about 26 minutes; the hold tiers are in `src/tv/seekStep.ts`). Notes from the build (#100): the acceleration restarts at 10 s when the direction changes, not only after a second's pause (`src/tv/seekStep.ts`); MediaRewind/FastForward are keyframe seeks like the arrows (Chapters, Resume and the Copy switch are the exact ones; since #288 both preview and commit one keyframe seek); the zones are a pure reducer over the key table (`src/tv/zones.ts`), Yellow, Blue, Green, Channel, the track keys and play/pause mean the same in every zone, and Enter in the lyrics zone also toggles the lyrics. The lyrics on/off and the Script chosen last stay for the rest of the session (module state, not stored). The hints bar at the foot of the screen is not shown in the Player (the OSD owns the screen).

### 6.4 Lyrics zone and tag row (Up)

- **Up** from the video reaches the **lyrics zone** with the top band shown: there **Right pulls the lyrics column in** (and, once it is in, steps to the next Version when the Song has several) and **Left hides it** (the chosen two-press gesture, since the colour keys sit in the 123 panel). The band names the state ("Lyrics ▸" / "◂ Lyrics"); when the Song has no lyrics the zone says why and the arrows do nothing. Down or Back returns to the video.
- A second **Up** reaches the **tag row** in the top band (Type, Artists, Song, then the Copy's container/codecs/resolution/Root as text, and "Playing from ‹list›"): Left/Right walk the tags, **Enter on a tag opens the grid** of that Type / Artist / Song's Videos, leaving the Player. Down returns to the lyrics zone, Back to the video. Notes from the build (#100): the grid *replaces* the Player on the screen stack (Back from it returns to where the Video was opened from, not to the Player); a Type tag opens a new fixed grid kind (`{ kind: "type" }`, the Videos of that Type); only confirmed Artists are tags; the Resume position is written on the way out. The audio state (§6.8) is text after the Copy's facts.

### 6.5 Button row and Chapter list (Down)

- **Down** from the video pins the bottom bar and focuses the **button row under the scrub bar**: **[Shuffle] [Repeat] [Copy] [Quality]** (Quality since #244: a list like the Copy list, Original then each Live stream size below the Copy's; "Only Original for this Copy" when there is none). Left/Right move, Enter acts (§6.7 for Shuffle and Repeat), Up returns to the video, Back returns to the video.
- **Down again** opens the **Chapter list** when the Video has Chapters (nothing otherwise): a vertical list of filled rounded rows (the Samsung tile look every menu option on the TV shares, no instruction line under it) over the video's left edge with time, title, the Song mark for a Chapter with a Song, a dashed "suggested" mark; the current Chapter marked and scrolled into view; Up/Down move, **Enter jumps** (exact seek), Back or Left closes back to the button row. The title band hides while the list is open.
- **Copy** opens a list in the same place: one row per Copy (container, codecs, resolution, size, Root), the playing one marked, a Copy the TV profile cannot play as-is marked **"via remux"** and greyed until Live remux is built. Enter switches **for this play only at the same timestamp**; nothing is remembered, as in the browser. Notes from the build (#100): Enter on a Chapter jumps and closes the list back to the video (the prototype did the same); Down with no Chapters, and Green, flash "No chapters"; a via-remux or unavailable Copy row is greyed and Enter on it flashes the not-built message or "Copy unavailable" and leaves the list open; the Copy to start with is the best Copy the TV plays as-is, so a local Copy that needs the remux does not shut out an external one that plays (`pickPlayable`), and the Player falls over to the next such Copy when one is lost.

### 6.6 OSD

- A **Netflix-style bottom bar** that fades after **3 s** and is **pinned while paused**. A zone (lyrics, tag row, button row, the Chapter and Copy lists) fades the same way: 3 s without a key closes it back to the video along with the OSD: the current Chapter's title and span, **"Next: ‹title›" in the last 20 s** (the next Chapter, or the next Playlist Entry when one is active), time and duration, a scrub bar with Chapter ticks and the Resume marker, then the button row. While a scrub preview is up (§6.3) the bar also carries the preview marker with the strip thumbnail and preview clock above it, the left time and the Chapter line show the preview, and the fill stays at the playhead; the marker moves by transform only (no layout per step).
- A **top band** with the Video title, the tag row and "Playing from" shows with the bar, on a dark rounded panel so it reads over a light video.
- Shuffle and Repeat changes, the seek step, "Resuming at m:ss", "Playlist ended", "No chapters", a Copy switch and errors flash in the OSD.
- "Next:" is read as: in the last 20 s of a Playlist Entry (a Chapter Entry's end, else the Video's) the next Entry's Video title; otherwise, in the last 20 s of a Chapter that has a next one, that Chapter; the last Chapter of a Video with no Playlist names nothing. A Repeat-list wrap names nothing (the reshuffle happens only when it does).
- **"Press Enter to play"** shows when autoplay is refused and clears on the first `play` event. A Copy that fails to decode while the Library Server answers (one retry first) shows "This Copy did not play (container codecs)"; a Library Server that does not answer, or a stream that drops, is not a failure: the Player shows "Lost the Library Server · retrying…" and loads the same Copy again with backoff (1.5, 3, 5, 8, 12, then every 15 s) until the server answers, and a network error that persists while the server answers ends in "Copy unavailable" (`src/shared/playback/retry.ts`, `RETRY`, the same on the desktop since #281; audit TV-2); a Copy needing a Live remux before it exists shows "This Copy needs the Library Server's remux (not built yet)". A Root that unmounts mid-play follows spec §4.2 (next Available Copy at the same time, else "Copy unavailable").

### 6.7 Playlist on the TV

The browser's Playlist (spec §4.8) **without the panel**; the pure state in `src/shared/playlist.ts` is reused as is.

- **Starts** from the **Shuffle tile** first in every Video grid (the grid as filtered: Library, Favorites with Chapter tiles giving Chapter Entries, search results, a Song's or Artist's Videos, a rail's See all), from **Shuffle in the side pane** (whole library), or from the **Shuffle button** in the Player with no Playlist active (whole library in library order from the current Video). It starts **shuffled** with Repeat **off**.
- **Shuffle button** with a Playlist active toggles the Play order; **Repeat** cycles off → list → one; both flash in the OSD and show their state on the button. Repeat shows "one" disabled when only Playing from and the Video has no Chapters (with Chapters it is drawn normally, since it reaches Repeat: chapter). **Repeat: chapter (TV only, the browser loops a Chapter with `L`):** after one, Repeat goes to **chapter** when the playhead is in a Chapter (else straight to off), then off; with only Playing from it goes Video loops → chapter → Video loops. It loops the Chapter the playhead was in when pressed, from its start to the next Chapter's start (the last Chapter loops from the Video's end), with exact seeks; it flashes "Repeat: chapter · ‹title›", lights the button and outlines the span on the scrub bar. As the browser's loops, a seek out of the Chapter (a scrub, the Chapter list) leaves playback free there, and coming back inside loops again. It is held by the Player, not the Playlist (whose Repeat stays one meanwhile), and ends when the Player closes or moves to another Video.
- **Entries, order, Repeat, unavailable skipping, end-of-Entry and "jumps to that Entry when opened from elsewhere"** are exactly the browser's. "Next:" in the last 20 s names the next Entry. At the end with Repeat off: paused on the last frame, OSD "Playlist ended".
- **Lifetime**: ends when a Video outside it is opened or another shuffle starts; **not stored**: exiting the app ends it, a relaunch starts clean. It is one module variable (`src/tv/playlistOps.ts`), so Back out of the Player to a grid keeps it, and opening a Video that is in it moves the cursor to that Entry (`jumpToVideo`).
- Playing inside a Playlist never writes Resume.

### 6.8 Resume, views and audio

- Opens at the shared Resume position without asking ("Resuming at m:ss" in the OSD, the position marked on the scrub bar); a `?t`-style open from a Chapter tile or Chapter list is exact. The Player asks `GET /api/videos/:id` once when it opens, because the library list may be older than a Resume written from the browser meanwhile. Writes per §2.5 (`text/plain` bodies, so the shell's origin needs no preflight; the server reads JSON whatever the content type).
- One view per Player visit.
- **Audio settings**: the Video's saved Audio settings are applied through the browser's Web Audio chain (`src/web/audioEngine.ts`, shared by moving it under `src/shared/` or importing it across). **If the R85H will not route `<video>` through Web Audio** (the Player build ticket tests this first), the TV plays the sound untouched and the tag row says "audio: untouched". No per-play preset on the TV (later, §10).
- **How the test is written** (#100, `src/tv/audioChain.ts`; the engine is imported across from `src/web/audioEngine.ts`, which gained `AudioEngine.probe()` and is otherwise unchanged): the chain is made **lazily on the first `play`** and only for a Video whose saved settings differ from the defaults (as in the browser: an untouched Video never passes through it, and says nothing in the tag row). Before the element is routed, the AudioContext is woken (`warm`, as soon as the settings arrive) and `probe()`d: it must be `running` and its clock must move. If it is not, or building the chain throws, or the clock stalls after the chain is built, the tag row says **"audio: untouched"** and the sound plays as the file has it (an element a context captured and then failed on is replaced by a fresh one). When the chain runs the tag row says **"audio: web audio"**. The HITL check on the TV is therefore a glance at the tag row of a Video that has saved settings. The settings come from `GET /api/videos/:id/audio` (the equalizer gains are in the state, so `/api/audio-presets` is not needed to apply them). Known limits: the unprocessed sound plays for the moment between `play` and the chain being built (about 0.3 s on a cold context); a context that is suspended at the first `play` (no gesture yet) is not retried for that Video.

---

## 7. Search

- Opened from the header or the side pane. **On-screen keyboard** on the left, driven by the D-pad: Latin, Cyrillic (with ө ү ң) and digits layers, space, backspace, a layer switch; a physical keyboard types too. **Right at the keyboard's right edge** reaches the results.
- Typing: Enter on a key types it; a physical keyboard types too and so do the remote's digit keys; Backspace deletes. The query is searched 220 ms after the last key. Enter on a layer switch (or space, backspace, clear) leaves focus on that key.
- Results on the right from `/api/search`, grouped **Songs / Videos / Artists** (the browser's Tracks and Albums groups are not shown), the matched text marked, lyric line under a Song matched through lyrics, counts per group. The browser's folding and ranking apply unchanged.
- Enter on a **Video** plays it (Playing from = the results); on a **Song** opens the grid of its Videos; on an **Artist** the grid of theirs. Back from results returns to the keyboard, Back again leaves Search.
- No voice input, no typed-letter jump list.

---

## 8. Remote key table

Registered by the shell (§4.1); one map shared by the shell and the UI (`src/tv/keys.ts`), tested as a pure table.

| Key (code) | Home and grids | Player |
|---|---|---|
| Arrows (37–40) | move focus; Left at a rail's start opens the pane; Right closes it | base: seek; zones per §6.3–6.5 |
| Enter (13) | open | pause / play; act in a zone |
| Back (10009) | grid → where it came from; home → pane; pane → exit | close zone, else leave the Player |
| Exit (10182, long Back) | exit the app | exit the app |
| ChannelUp / Down (427 / 428) | page the grid | page the lyrics |
| MediaPlayPause (10252), MediaPlay (415), MediaPause (19) | — | pause / play |
| MediaRewind / FastForward (412 / 417) | — | ±60 s |
| MediaTrackPrevious / Next (10232 / 10233) | — | `<` `>` Playing from or Playlist |
| Yellow (405) | — | lyrics on / off |
| Blue (406) | — | cycle Script |
| Green (404) | — | Chapter list (same as Down, Down) |
| Red (403) | — | next Version of the lyrics |
| Info (457) | state overlay (debug; kept, dimmed) | state overlay |
| Digits (48–57) | typed-address field in the shell; typed into the Search keyboard; otherwise unused | unused |

Nothing frequent lives only on a colour key: lyrics (Up, side arrow), Script (Blue), Chapters (Down, Down), shuffle and repeat and Copy (Down).

---

## 9. Implementation plan

Five chained task tickets (Claude Sonnet 5.5), each a PR on `task/<slug>` with `bun test` on the pure parts it introduces, `tsc --noEmit` clean, a scripted or hand smoke run recorded in a comment, and this spec amended in the same PR where it got something wrong. 3 and 4 need 1 and 2; 2 can run beside 1; 5 is deferrable.

1. **`tv-server`** (§2, §3.1–3.3): the second listener and the TV button, Approved TVs (migration, allowlist, prompt, menu, indicator), the fixed route list, `X-Tuva-TV`, CORS for `/thumbs`, the TV Playback profile as data with the pure decision and the per-Copy scan-time result (migration, stale-version re-judging), `/api/videos` carrying it, the Resume and view writes over the TV listener, the hard stop. Tests: route list (every unlisted route 404s on 4401), allowlist states, the decision over the census combinations and portrait files, profile-version staleness.
2. **`tv-shell`** (§4): `tv/shell/` with config.xml, discovery, offline states, key registration, loading the UI from the Library Server, `scripts/tv-install.ts`, `tv/shell/tv.json`, the README with the certificate checklist. HITL: Developer Mode, Certificate Manager. Serves a placeholder `/tv.js` until 3 lands.
3. **`tv-home`** (§5, §7, §8): `src/tv/` in Preact bundled by `web.ts`, the key map, focus engine, rails, side pane, grids (Shuffle tile, Chapter tiles), Search with the keyboard, Random, Playing from snapshots. Tests: the key map, the focus geometry, the Favorites tile builder.
4. **`tv-player`** (§6): layout, lyrics column and backdrop, zones, button row, Chapter and Copy lists, OSD, seeks with the keyframe index, Playlist without the panel, Resume and views, Audio settings with the Web Audio test and the untouched fallback. HITL on the TV: type size, the backdrop, Web Audio. Tests: seek acceleration, zone transitions, Playlist stepping through `src/shared/playlist.ts`, the "via remux" marking.
5. **`tv-live-remux`** (§3.4): the HLS Live remux endpoint, one at a time, bypassing the queue, temp segments, kill-and-restart on seek, the Copy list's "via remux" rows becoming playable. Deferrable: no Copy needs it today.

---

## 10. Later

Decided out of the TV build, kept as the next tickets when wanted:

- a **per-play Audio preset** picker on the TV (ADR 0004 allowed it; no place for it in the chosen Player);
- the **Playlist panel** on the TV ("show played", jumping to an Entry);
- a stored Playlist per Approved TV that survives a relaunch;
- **themes** on the TV;
- an in-app certificate-expiry warning;
- re-downloading 4K and AV1 Copies at 1080p (#61) is unrelated to the TV, which plays them as-is.

## 11. Out of scope

- Streaming away from home; any access from outside the home network; auth beyond the IP allowlist.
- Editing anything from the TV: Chapters, headers, Artists, Songs, lyrics, merges, Favorites, deletes, relocates.
- Studio playback, Rescan, screenshots, the Audio panel's wand, the State panel's editing actions.
- Video transcoding of any kind (reversed by ADR 0012: the Live stream re-encodes); tone-mapping; frame-rate conversion (except the Live stream's encode mode capping at 60 fps); AVPlay.
- Voice search; a typed-letter jump list; Tracks and Albums in TV search.
- Multiple TVs playing at once as a designed case (each Approved TV works; nothing arbitrates).

---

## 12. Send to TV (#363)

Play a Video right now on a TV that has the TV app open, from a Mac. This section is the contract the browser's button (#364) is built on.

### 12.1 Connected TV

An Approved device of `kind = 'tv'` whose TV app holds `GET /api/tv/next` open, or whose last one ended within 5 s. Approved, or "made a request in the last 60 s" (§2.4), is not enough.

### 12.2 The long poll and the Macs' routes

- `GET /api/tv/next` (Approved TVs; 403 to a Mac): held up to 25 s, then `{ play: null }`; answers `{ play: { videoId, startS: number | null } }` as soon as a Video is sent. A second poll from the same TV releases the older one (`{ play: null }`) and the newest gets the send. A send that arrives between two polls waits for the next one; the newest wins, and it is dropped after 10 s. Nothing is persisted. A hang-up, Remove, or the Library Server turning off releases the poll. It does not count as the TV talking (§2.4, `last_seen_at`) and is not in the request log unless refused. `HEAD` answers `{ play: null }` at once.
- `GET /api/tvs` (Approved Macs): `{ server, tvs: [{ ip, model }] }`, this server's name and its connected TVs.
- `POST /api/tvs/:ip/play` `{ videoId, startS }` (Approved Macs): 200 `{ ok: true }`; 400 bad input; 404 unknown Video; 409 `{ error }` when the TV is no longer connected or this server has no playable Copy (not there, or its drive unplugged). A playable Copy is any Copy, not Missing, on an Available Root: one the TV cannot play as-is goes as a Live stream (§3.2).

### 12.3 Localhost routes

For the browser; never answered for a request the Library Server passed in.

- `GET /api/send-to-tv` → `{ tvs: [{ id, name, server: "here" | "home", serverName }] }` (`SendToTvDto`): this Mac's connected TVs, and those of its Home Server when one is set (asked through `/api/tvs`, given 2 s; unreachable adds none). `id` is opaque. `name` is "Samsung TV", "LG TV", "Google TV" or "TV" from the model, with the last number of the IP added only when two would read the same.
- `POST /api/send-to-tv` `{ tv: id, videoId, startS }` → 200 `{ ok: true, name }`; 409 `{ error }` (TV gone, no playable Copy on its server, Home Server not answering); 404 unknown Video; 400 bad input (`startS` is null or a finite number ≥ 0).
- For a Home Server TV the Video id is translated to the Home Server's id by the stored home index matching (home-server-spec §5.1: `id`, `youtube_id`, `content_hash`; a `home_video` row keeps its id).

### 12.4 The TV app

- Polls only while the library is loaded and the app is in front (`visibilityState`), so a connected TV is one that can play. Errors back off 1 s, 2 s, … up to 15 s; a 404 (an older server) waits 5 minutes.
- A sent Video opens the Player at `startS` (null: the Resume position) over any screen or the pane; Back returns to where the TV was. Over a Player, the Resume position of the Video playing is written (none inside a Playlist, §6.7) and the new Player takes its place, so Back goes where it would have. A running Playlist ends. Playing from is library order.
- A Video the loaded library does not have makes the app read the library again first.
- No key press is needed to start: the TV platforms allow it (the Google TV shell sets `setMediaPlaybackRequiresUserGesture(false)`). No shell changes.
- Not yet verified on hardware: a send while the TV's own screensaver is up. A shell the screensaver stops or hides is not connected meanwhile.

### 12.5 The button (#364)

The browser's half: one button with one icon (a TV with a play triangle), shown only while some connected TV can play the Video.

- **Which TVs**: a TV here needs a Copy that plays on this Mac (`available`; a Home Server Copy does not count); a Home Server TV needs a usable Copy there (`homeCopies`, also when the Video is on this Mac too). None: no button. The 409 of §12.3 is the backstop.
- **On cards** (Library, results page, Favorites Videos and Chapters): bottom left of the poster, on hover and on keyboard focus (always on a screen with no hover), reached with Tab from the focused card. A press never opens the card and leaves Playing from alone.
- **In the search dropdown**: on a hovered or chosen Video or Chapter row; Tab from the box reaches the chosen row's.
- **In the Player view**: beside the folder icon, also when that one is hidden; not on the Not on this machine panel. It sends the current position and pauses this Player (Studio playback stops) once the send succeeded.
- **Start**: a card sends null (Resume); a Chapter, or a result reached through a Chapter, sends its start.
- **One TV**: a press sends at once. **Several**: a menu of names, with each Mac's name when they are on two servers.
- **Feedback**: a toast, "Playing on Samsung TV", or the server's error; a failed send re-reads the list.
- **The list**: one poll of `GET /api/send-to-tv` for the page, every 5 s while the tab is visible, none while it is hidden, and again when it is shown.
