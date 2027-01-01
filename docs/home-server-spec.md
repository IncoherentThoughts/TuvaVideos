# TuvaVideos Home Server specification

Assembled 2026-11-26 from the grilling session that settled the design. Decisions: [ADR 0011](adr/0011-the-mac-mini-is-the-home-server-reached-over-tailscale.md) (Home Server, Tailscale, Approved devices) and [ADR 0012](adr/0012-live-streams-may-re-encode-video.md) (Live streams may re-encode). Vocabulary: `CONTEXT.md` (**Library Server**, **Home Server**, **Approved device**, **Live stream**, **On the Home Server**). Amends `docs/tv-spec.md` §2, §3.4, §4.2–4.3 and §11 and `docs/sharing-spec.md` §1 (Favorites and Resume per machine) where they disagree; this document wins.

Points marked **[proposed]** were not put to the user in the grilling; they are this draft's defaults and are listed again in §13.

---

## 1. Product, people and constraints

The library lives on a TerraMaster USB drive plugged into the **Mac mini** (Apple M6, ffmpeg 9 with VideoToolbox), Root `/Volumes/Server/Khöömei/Collection`, 2,180 Copies. The mini becomes the **Home Server**: it serves on its own, the Samsung TV reaches it without any other Mac running, and the user's other Macs (the laptop) stream the Videos they lack from it, at home and away, over Tailscale.

### Who

- **The owner** is the only person who connects to the Home Server from other machines. Their Resume positions and Favorites follow them across their machines through it.
- **Other Members** (later, editing link data and adding Videos) never connect to the mini. They keep their own libraries and get link data through Sharing, unchanged.

### Standing constraints

- **Tailscale is the only way in from away.** Nothing is exposed to the public internet; no port forwarding, no tunnel, no app-level login.
- **Remote Macs are watch-only on the server.** Browse, play, Resume, Favorites, download a Copy. Edits to link data go through Sharing as today; Studio, Rescan, Roots, deletes and screenshots stay local to each machine.
- **A local Copy is preferred over the Home Server's** whenever one is usable (§5.3).
- **Original quality by default, everywhere.** Lower qualities and automatic re-encoding come from the Live stream (§7); nothing is cached.
- The localhost app on 127.0.0.1:4400 is unchanged. The Library Server stays on **4401**.

---

## 2. Library Server

The TV Server of `docs/tv-spec.md` §2, renamed, serving Macs as well as TVs.

### 2.1 Listener and health

- Same listener, port and route list as today, plus the Mac-only routes of §2.3.
- `GET /api/health` keeps `app: "TuvaVideos TV Server"`, because installed TV shells match on that string (`tv/shell/discovery.js`, `HEALTH_MARK`) and a shell change costs a reinstall with the Samsung certificate. It gains `name` (the Mac's computer name), `home` (true on the Home Server), `drive` (`"mounted"` when any Root is mounted, else `"unmounted"`) and `version` (the app's commit). Code renames `TV_APP_NAME` and friends to Library Server names; the wire string stays. **As built (#237):** `version` is the short git commit of the checkout the app runs from (package.json's version when there is no git); `home` follows the "This Mac is the Home Server" toggle (§4.1, #240); the `TV_APP_NAME` constant is gone, the wire string lives in `src/server/libraryServerHealth.ts` (`HEALTH_APP`), and the TV page's `<title>` reads "TuvaVideos Library Server". The top bar button reads "Library Server" ("Library Server on · ip:port" while serving). The shell's own wording (`tv/shell`) says "Library Server" since #245 (on a TV once the shell is reinstalled); `HEALTH_MARK` still matches "TuvaVideos TV Server".

### 2.2 Serve on launch, login and sleep

- A per-machine setting, **Serve on launch**, off by default (laptops keep today's behaviour: off at every launch, started from the top bar).
- With it on, the app starts the Library Server at launch, and **Open at login** becomes available: the app installs a LaunchAgent in `~/Library/LaunchAgents` that starts the app bundle at login **without opening a browser tab** (`--background`). **[proposed]** LaunchAgent rather than a Login Item, since the app is a Bun process inside a bundle built by `scripts/make-app.ts`.
- While the Library Server is on and Serve on launch is set, a `caffeinate -i -w <pid>` child keeps the Mac from idle-sleeping; it ends with the process.
- **As built (#238):** the setting is `download_setting.serve_on_launch` (that table is the machine-local key/value store; no migration), shown as two checkboxes ("Serve on launch", "Open at login") in the Library Server menu of the top bar, `GET`/`POST /api/serve-on-launch`. Turning Serve on launch off also removes the LaunchAgent. The LaunchAgent (`com.incoherentthoughts.tuvavideos.plist`, `RunAtLoad`) runs `~/Applications/TuvaVideos.app/Contents/MacOS/TuvaVideos --background`; the bundle's launcher now forwards its arguments to `bun run start` (re-run `bun run app` to pick that up), and `--background` sets `openTab` false, also for a relaunch that finds the app running. It is only a file: nothing calls `launchctl`, macOS loads it at the next login. `TUVA_LAUNCH_AGENTS_DIR` moves the folder (tests, smoke). Caffeinate starts when the listener comes up with the setting on and stops when the Library Server stops. None of this is available on a passive server or off macOS. The TV page asks `/api/health` before loading the library; on `drive: "unmounted"` (no Root at all counts) it shows "Server drive not connected" and looks again every 10 s; Try again, Another connection (Back) and Exit lead out of it (tv-spec §4.3).
- **Drive not plugged in**: the server keeps serving. Videos on unmounted Roots are Unmounted as today; health reports `drive: "unmounted"`, and the TV shows **"Server drive not connected"** instead of a grid of unplayable Videos. Macs do not show the Home Server's Videos as On the Home Server (as built, #240: they stay Not on this machine and `home_video` rows hide; see §5.2).

### 2.3 Routes for Approved Macs

Everything Approved TVs get (tv-spec §2.3), plus:

| Route | Purpose |
|---|---|
| `GET /api/home/index` | Every Video with its Copies, identity (`id`, `youtube_id`, `content_hash`), Copy facts and the **browser** Playback profile decision per Copy, and their title, Latin title, Type and Chapters (§5.1). `ETag` so an unchanged index costs nothing. **As built (#240):** titles, Type and Chapters go for **every** Video, not only never-Shared ones: a Mac that does not Sync (Standalone, signed out) has no Shared data for an unmatched Shared Video. Only Videos with a Copy that is not Missing are listed; each Copy carries `available` (its Root mounted there). Chapters are the confirmed ones (Suggested left out). Route kind `mac` on the route list (403 to anything but an Approved device of `kind = 'mac'`); the body is built by the localhost handler, ETag = hash of the JSON, `If-None-Match` → 304. |
| `GET /api/me/state?since=<ts>` | Resume positions and Favorites changed since `ts` (§6). **As built (#242):** `ts` is the Home Server's own clock (the `now` of the previous answer), compared with `me_changed_at`, so a write that reaches it late from an outbox is still handed on. Answer `{ now, resume: [{ video, resumeS, resumeAt }], favorites: [{ video, startMs, favoritedAt, favoriteAt }] }`, `video` = `{ id, youtubeId, contentHash }`. |
| `PUT /api/me/resume`, `PUT /api/me/favorite` | Writes from another machine of the owner's (§6). **As built (#242):** same row shapes as the state answer; `200 { result: "applied" \| "older" \| "unknown" }` (a Video or Chapter the Home Server does not have is `unknown` and dropped from the outbox). |
| `PUT /api/me/favorites` | **Added (#242):** the first-connect replace (§6.2), `{ favorites: [{ video, startMs, favoritedAt }] }`; writes `favorites.before-home-sync-<date>.json` (`-2`, `-3`… when taken) into its data dir first; answers `{ starred, unstarred, unknown, backup }`. |
| `GET /api/approvals`, `POST /api/approvals/:ip` | Pending TV approvals and Allow / Deny (§3.2). |
| `GET /api/tvs`, `POST /api/tvs/:ip/play` | **Added (#363):** Send to TV (tv-spec §12): the TVs connected to this server, and "play this Video on that one now". Answered by the Library Server; a Mac's localhost app calls them for its own `/api/send-to-tv`, translating the Video id by §5.1's matching. |
| `GET /copy/:id` with `download=1` | The whole file for a Download from the Home Server (§8), Range-resumable. **As built (#246):** Macs only (403 to a TV), 503 `retry-after` while the Copy's Root is unmounted; the index's Copies carry `relPath`. |

Macs never get anything the TV is denied (tv-spec §2.3, "Never exposed").

---

## 3. Approved devices

Migration: `approved_tv` becomes **`approved_device`** (`ip`, `kind` `tv`|`mac`, `name`, `model`, `via` `tailscale`|`click`, `tailscale_login`, `approved_at`, `last_seen_at`); existing rows become `kind = 'tv', via = 'click'`. Migration `0025_approved_device.sql` (table rebuilt, `kind` and `via` CHECK-constrained, defaults `'tv'` and `'click'`); `name` is a Mac's computer name and stays NULL for TVs, which have only `model`.

### 3.1 Tailscale devices, on sight

- A request from a Tailscale address (100.64.0.0/10, or fd7a:115c:a1e0::/48) is checked with `tailscale whois --json <ip>` (CLI at `/usr/local/bin/tailscale`, else inside `/Applications/Tailscale.app`). If the peer's user is the same as this Mac's own Tailscale user (`tailscale status --json` → `Self.UserID`), it is an Approved device at once, `via = 'tailscale'`, `kind = 'mac'` unless whois says otherwise. Another user's device, or a failed lookup, falls through to §3.2.
- Results are cached per IP for 10 minutes. The decision is a pure function over the two JSON answers (tested without Tailscale).
- Macs always reach the Home Server by its Tailscale name (§4.1), so they come in over Tailscale even at home; the click path is for TVs.
- **As built (#239):** `src/server/tailscale.ts` (`tailscaleDecision`, `TailscaleCheck`). The peer's user is whois `Node.User` (else `UserProfile.ID`); a tagged node (`Node.Tags`) is never the owner's, so it falls through like another user's. "Unless whois says otherwise" means `Node.Hostinfo.OS` of `tvOS`, `webOS`, `tizen` or `androidtv` → `kind = 'tv'`; every other same-user device (an iPhone, a Linux box) is stored as `'mac'`, the only other kind. `name` is `Hostinfo.Hostname` (else the MagicDNS short name), `tailscale_login` is `UserProfile.LoginName`. Same-user and other-user answers are cached 10 min; a **failed lookup is cached only 30 s**, so a Tailscale that was down is retried soon. The Library Server's Host check (DNS rebinding, SEC) also accepts a MagicDNS name `<host>.<tailnet>.ts.net`, since Macs use it. `TUVA_TAILSCALE` points at a stub CLI for tests and smoke runs (`test/fixtures/tailscale/stub.sh`); with it and `TUVA_TV_LOOPBACK=1`, loopback and the Mac's own addresses are looked up too, so two test machines on one Mac stand in for the tailnet.

### 3.2 Everyone else, one click from any approved Mac

- Unchanged on the server Mac's own tab (tv-spec §2.2).
- In addition, every Mac with this Library Server set as its Home Server shows that server's pending approvals in its own top bar, **"Allow TV at ‹IP› on ‹mini name›? Allow / Deny"**, from `GET /api/approvals` polled every 5 s while the laptop is connected. Allow or Deny goes through `POST /api/approvals/:ip`. Nobody needs to sit at the mini.
- The top bar menu on the mini lists Approved devices with kind and how they were approved; Remove works for both (a Tailscale device removed is re-approved on its next request: removing it only clears the row).
- **As built (#239):** `GET /api/approvals` answers `{ server: <computer name>, pending: [{ ip, model }] }`; `POST /api/approvals/:ip` takes `{ "allow": true | false }` and answers the same shape (404 when that IP is no longer pending, e.g. answered on another Mac). Both are on the Library Server's route list as kind `approvals` and are refused (403) to anything but an Approved device of `kind = 'mac'`, so a TV never approves another. A Mac's polling of them updates `last_seen_at` but does not count as the server "talking" (the button's playing / browsing state). The browser never calls another machine: this Mac's localhost app proxies them as `GET /api/home/approvals` and `POST /api/home/approvals/:ip` (`src/server/homeApprovals.ts`), answering `{ configured, connected, server, pending }`; the top bar component (`src/web/HomeApprovals.tsx`) polls every 5 s while connected, every 30 s while the Home Server does not answer, and stops when none is set. The target is the stored Home Server setting (§4.1, `HomeServer.target`); `TUVA_HOME_SERVER` overrides it (tests and smoke runs).
- **As built (#344), Allow lets a Mac in**, whoever its Tailscale user is. A companion's requests to its Home Server (health, home index, approvals, me state) carry `X-Tuva-Mac`, the computer name percent-encoded (`src/server/companion.ts`). A request with any Origin does not count as a companion. The waiting device is then listed with `mac: <name>` (control and direction characters removed, at most 40), both prompts read "Allow Mac “‹name›” at ‹IP›?", and Allow stores `kind = 'mac'` with the name. Allow grants only what was shown: it carries `mac: true|false` (`POST /api/tv/approve`, `/api/home/approvals/:ip`, `/api/approvals/:ip`); if a TV was shown, or the field is absent (an older caller), the address is stored as a TV and a waiting Mac request stays, to be asked for by name; if a Mac was shown and the entry is none, it is stored as a TV. A companion that sends no header waits, and is stored, as a TV.
- A row of `kind = 'tv'` never becomes a Mac from the header alone: it keeps its TV rights and waits for a new Allow (this is also how a Mac stored as a TV earlier gets in). A Tailscale device of the same user is upgraded without a prompt. Deny silences the address until the next turn-on and leaves the TV rights as they are.
- A `kind = 'mac'` address is refused with a `null` or `file://` Origin (tv-spec §2.3).

---

## 4. Picking a server

### 4.1 On a Mac

- Control center gains **Home Server**: a single field holding a Tailscale name or address (`mac-mini`), with Test (calls health, shows name, version and drive). Empty means no Home Server; nothing in §5–§8 runs.
- On the mini, the field shows **"This Mac is the Home Server"** instead (a toggle, which sets `home: true` in health). A Mac that is its own Home Server never connects to itself.
- Connection state shows in the top bar: "Home · mac-mini" (connected), "Home · unreachable" (§9). Health is checked at launch, on focus when the last check is older than 60 s, and every 30 s while anything is streaming from it.
- **As built (#240):** there is no control center yet, so the field lives in the top bar's **Home** button menu (`src/web/HomeServer.tsx`): the field (`mac-mini`, `100.101.1.2`, `name.tailnet.ts.net:4401`, `[fd7a::1]`; the Library Server port 4401 when none is given, `homeBase` in `src/shared/homeIndex.ts`), Test (health: name, version, drive, and whether it is set as the Home Server there), Save, Clear, the "This Mac is the Home Server" checkbox, the connection line and the index's Refresh. The button reads "Home Server" (dim) when nothing is set, "Home · ‹name›" / "Home · unreachable", and "Home Server · this Mac" with the toggle on. Stored in `download_setting` (`home_server`, `home_self`; machine-local, no migration); `GET`/`POST /api/home`, `POST /api/home/test`, `POST /api/home/refresh` (`src/server/homeServer.ts`). With the toggle on the field is kept but ignored. Saving another address drops the old index. "At launch" is when a tab opens (a forced check and index fetch); the 30 s check while streaming arrives with streaming (#241).

### 4.2 On the TV

Replaces tv-spec §4.2's "first answer wins". **Shell change**: needs a reinstall (`bun run tv-install`).

- **At startup** the shell tries the last address and runs the /24 sweep together (2 s), collecting every server that answers. One server (or only the last one) answers: connect straight away, no prompt. More than one: a **server picker** listing each by `name`, Home Server first and marked, the last used one focused.
- **During a session** the side pane's menu gains **Server: ‹name›**. Choosing it lists the servers found by a fresh sweep; picking one stops playback (Resume is written first) and the shell reloads the UI from that server. Switching is only ever by hand.
- **If the server drops** (tv-spec §4.3, two missed health checks), "‹name› stopped answering" offers Look again (sweep and picker) or Back to the connection chooser (tv-spec §4.3).
- Each server serves its own UI, so the TV may show slightly different UI versions on the mini and a laptop. Accepted.
- **As built (#245):** the "(2 s)" is each probe's timeout, not the whole step: collecting every answer means waiting for the whole /24 (32 in flight, so up to about 16 s when absent hosts hang instead of refusing); the looking screen names the servers found so far meanwhile. Picker order: Home Server first, then by `name` (case-insensitive), servers without a name last by address; `home` is false everywhere until #240, so today it is by name. A pick by hand (side pane) is stored as a one-shot pin (`tuva.tv.pin`) and the shell reloads; the reload asks that address first (three tries) and connects without sweep or picker, falling back to the sweep if it is gone. The UI's `restart()` (403, dead stream) pins the current server the same way, so it never lands on the picker for a server that is still up. The fresh sweep behind **Server: ‹name›** also re-asks every server that answered earlier in the run (e.g. a typed address off the /24). Resume is already written when the pane is open: the Player is never mounted under the side pane (it writes on close). "‹name› stopped answering": Enter reloads the shell (sweep, picker when several), Back exits; a server without a name shows as "The Library Server". The shell gives the UI `window.tuvaTv.server` / `servers()` / `switchTo(address)`; a UI on an older shell hides the item. **Amended (2026-11-28):** the Home Server wins at startup: as soon as a server with `home: true` answers, the sweep stops and the TV connects to it, with no picker (whichever Mac was used last). The picker shows only when several answer and none is the Home Server; any other server is reached by hand from the side pane. **Google TV (2026-12-29):** no sweep at startup when the last address is the only known server that answers; new servers are found by a slow sweep during the session (tv-spec §4.6).

---

## 5. A Mac streaming from the Home Server

### 5.1 The home index

- The laptop's companion fetches `GET /api/home/index` at connect, on window focus when older than 10 minutes, and from a refresh button; never on a timer. It is stored in two tables in the laptop's `library.db`: **`home_copy`** (the mini's Copy id, its Video's identity, facts, browser decision) and **`home_video`** (Videos the laptop does not know, with the mini's title, Latin title, Type and Chapters). Both are replaced wholesale at each fetch. **[proposed]** separate tables so nothing from the mini ever touches the laptop's own rows, Shared data or Sync.
- **Matching**, per mini Video: the same `id` (every Shared Video), else the same `youtube_id`, else the same `content_hash`. Unmatched mini Videos go to `home_video`.
- **As built (#240):** migration `0026_home_index.sql`. `home_copy` holds every Copy of the index (with its Video's identity on the mini); `home_video` the Videos unmatched at the fetch. The ETag, fetch time and server name are `download_setting` keys. Matching (`matchHome`, `src/shared/homeIndex.ts`) takes `id` matches first, so a Shared Video keeps its twin even when another mini Video shares its `youtube_id`, and a laptop Video is matched at most once. It runs again whenever the grid is built, so a Video downloaded here since the fetch replaces its `home_video` row at once. "At connect" is a tab opening and a saved field (both force a fetch); focus asks the server, which fetches only when the index is older than 10 minutes (or the last check failed); the menu's Refresh forces it. A 403 from the mini ("not approved") shows as unreachable with that reason.

### 5.2 What shows

- A laptop Video with no usable local Copy and a matched `home_copy` is **On the Home Server**: server mark, not greyed, playable. With no match it stays **Not on this machine**.
- Each `home_video` row appears in grids, search and Favorites as a Video **On the Home Server**, with the mini's titles, Type and Chapters, **read-only** here: no tag editing, no Chapter editing, no Share. Its Thumbnails are proxied from the mini's `/thumbs`.
- Shared Videos keep the laptop's own Shared data as their titles and tags; the mini's copy of those is ignored.
- **As built (#240):** `GET /api/videos` (and `/api/videos/:id`, `/api/favorites`) carry `home: { copies, server }` on a matched Video and append the `home_video` rows as `homeOnly: true` VideoDtos; never for a request the Library Server passes in (TVs, other Macs). Presence gains `home` (`src/shared/presence.ts`): no usable local Copy and a usable Home Server Copy; it wins over Unmounted (it plays without the drive). Only Copies whose Root is mounted on the mini count: with the mini's drive unplugged its Videos stay Not on this machine here and its `home_video` rows hide (§2.2 said "Unmounted"; showing a Video as Unmounted that has no Copy on this Mac would ask the user to plug in a drive they do not have). The card is lit with a server mark in §7.1's corner; Now playing opened an "On the Home Server" panel instead of the Player until #241; it now opens the Player (§5.4). Search adds `home_video` rows whose title or Latin title contains the folded needle (no Song, Artist or Chapter matching for them). `home_video` rows are read-only: no edit route knows their id (404), and Now playing hides the edit controls. Their Thumbnails come through `/home/thumbs/:id/poster.webp` (the mini's poster, proxied; no scrub strip). Favorites shows the mark on the laptop's own Favorites; `home_video` rows join Favorites with §6 (#242), since Favorites of the mini are not in the index. While the Home Server is unreachable, nothing of this shows (§9). A health check that finds the drive gone or back takes effect at once and fetches the index again for that change (#346); with the drive away these Videos are not in the grid, and Now playing of one says the Home Server's drive is not connected (`homeDriveAway`). With several Roots, health says `unmounted` only when all are; one of several going or coming back shows at the next index fetch.

### 5.3 Preferred Copy

The selection rule gains one step: a **local** Copy that is usable (Root mounted, not Missing) is always first; then the Home Server's Copies, ordered by the existing rule (plays as-is under the browser profile, larger resolution, smaller size). The per-play Copy switcher lists both groups, the remote ones labelled "Home Server".

- **As built (#241):** `preferredCopies(local, home)` in `src/server/ranking.ts` (pure): this Mac's usable Copies in their own order, then the Home Server's ranked by `compareCopies` (every one counted as not local), then this Mac's unusable Copies (still listed in the switcher, disabled). A VideoDto keeps `copies` for this Mac's own Copies only and gains `homeCopies` (a matched Video and a `home_video` row alike; a `home_video` row's `copies` is now empty), so delete, relocate, the Copy count and presence never see a remote Copy. A Home Server Copy in the Player's list has `homeId` (its id there) and `id = -homeId`, unique beside local ids; `url` is `/home/copy/:homeId`. The switcher shows the server mark and "Home Server" on those rows.

### 5.4 Playback path

- The browser never talks to the mini. The laptop's companion proxies `/home/copy/:homeCopyId` and `/home/live/…` to the mini's `/copy/:id` and `/live/…`, passing Range through. **[proposed]** One origin for the tab (no CORS, no mixed state), and the Approved device is the laptop's Tailscale address.
- On the Library Server `/copy/:id` today picks the file by the **TV** Playback profile (`src/server/tv.ts`, the `copy` route). For a request from an Approved device of `kind = 'mac'` it picks by the **browser** profile instead, as the localhost app does (`src/server/api.ts`, the `order === "fallback"` branch): the Copy, or its Fallback when the browser needs one.
- Keyframe index: fetched from the mini (`/api/copies/:id/keyframes`) through the same proxy, so Keyframe seek works.
- Audio settings: those of the laptop's own Video when it has one; for a `home_video`, the mini's saved Audio settings, read-only.
- **As built (#241):**
  - The proxy (`src/server/homeProxy.ts`) passes exactly these, GET/HEAD, from the localhost app only (never for a request the Library Server passes in): `/home/copy/:id`, `/home/live/:id/(index.m3u8|seg<n>.ts)?q=`, `/home/api/copies/:id` (Copy state: a Fallback being made on the mini is waited for as a local one), `/home/api/copies/:id/keyframes`, `/home/api/videos/:videoId/audio`. Request headers `range` and `if-range` go up; status and `content-type`, `content-length`, `content-range`, `accept-ranges`, `retry-after`, `cache-control`, `etag`, `last-modified` come back; nothing else either way. The upstream request is cancelled when the tab's goes away; 15 s to first byte, then no limit. No Home Server: 404; no answer: 502; a 403 from the mini (this Mac not approved there): 502.
  - The Library Server marks a request from an Approved Mac (`markMacRequest`, `src/server/tvRequest.ts`) besides marking it as passed in; `/copy/:id` gives such a request the browser branch (file, else Fallback, else 503 while the Fallback is made on the mini). Everything else about passed-in requests (no `/api/home/*` view, paths stripped) is unchanged.
  - The Player reads the playing Copy's routes from `copyRoutes` (`src/shared/copies.ts`); a Resume write while a Home Server Copy plays sends `copyId: null` (the id is not one of this Mac's).
  - Audio settings for a `home_video`: the Audio panel shows the mini's settings with its controls disabled and no Auto or Reset ("‹server›'s settings for this Video, read-only here"); nothing is written. Auto never reads a Home Server Copy whole (no PCM route through the proxy).
  - The 30 s health check while streaming, the "Home Server unreachable" pause and Retry are §9 (#247, as built there); until then a dropped stream failed like a broken Copy.
  - A Mac streaming from the Library Server counts as its activity like a TV (the top bar's "playing" line names its address).

---

## 6. Resume and Favorites follow you

### 6.1 Data

- Migration: `video_local.resume_at`, `video_local.favorite_at` (time of the last star or unstar; `favorited_at` null with `favorite_at` set means unstarred), and `chapter_local.favorite_at` likewise. Existing rows: `resume_at = last_played_at`, `favorite_at = favorited_at`.
- Keys between machines are the **Video identity** (`youtube_id` else `content_hash`), not `id`, so Unshared Videos match. Chapters are keyed by (Video identity, Chapter start in ms). **[proposed]** Chapter ids differ between machines for Unshared Videos.
- The Home Server is the store. Every write on a connected Mac goes to its own `library.db` first, then to the mini; while unreachable it waits in a **`home_outbox`** table and is sent in order on reconnect.
- **Newest wins** on both sides, by `resume_at` / `favorite_at`. At connect and on each focus check the laptop pulls `GET /api/me/state?since=<last pull>` and applies newer rows.
- **As built (#242), corrections and additions:**
  - Identity is matched as in §5.1: `id` first (every Shared Video), else `youtube_id`, else `content_hash` (the shared `matchHome`), not `youtube_id`/`content_hash` alone. A Chapter matches by its start rounded to whole ms among the Video's confirmed Chapters; a Chapter the other machine lacks is skipped (never created).
  - Migration **0027** also adds `me_changed_at` to `video_local` and `chapter_local` (this machine's clock at the last Resume/Favorite change, local or applied), which `since` is compared with; and `home_me` (the Home Server's Resume and Favorite of its own Videos this Mac does not have, by their id there, so a star on a `home_video` row works and shows). An unstar now keeps the `chapter_local` row (with `favorite_at`) instead of deleting it.
  - `home_outbox` is sent oldest first and only the last write per key (kind + Video id + Chapter ms) is sent; it stops at the first network failure or refusal (403/5xx) and keeps the rest; 400/404/422 drop the entry. After each local write the outbox is tried at once; a pull follows the outbox at connect and on focus (`POST /api/home`, `/api/home/refresh`).
  - Settings in `download_setting`: `home_server_first_sync_at` with `home_first_sync_base` (first connect is per Home Server address: setting another one asks again), `home_state_since` / `home_state_base`, `home_state_pulled_at`. Before the first-connect replace only Resume syncs, both ways; local stars are not queued (the replace sends them all) and the Home Server's Favorites are not pulled.
  - **Audit fixes (#345):** a Video only the Home Server has keeps its Resume in `home_me` (also while the server is away) and is sent like any other; its view is counted on the Home Server if that answers, else not at all. A write made while the outbox is being sent goes in a second pass right after. When such a Video becomes this Mac's (downloaded, or arrived otherwise), its `home_me` state moves to the Video, newest wins. Changing or clearing the Home Server keeps `home_me` (it may hold the only copy) and makes the next pull ask for everything. Times are converted between the two machines' clocks: the Mac measures the offset from the `now` of `GET /api/me/state`, keeps it in `download_setting` (`home_clock`) until it changes by 2 s or more, and ignores offsets under 2 s.

### 6.2 First connect: back up, then the laptop replaces the mini

1. The first time a Mac connects to a Home Server (no `home_server_first_sync_at` in its settings), Favorites do not sync yet. A dialog says the laptop's Favorites will replace the mini's and asks for a backup: **Export Favorites…** saves a JSON file (Video identity, Chapter start, `favorited_at`, title for the reader) where the user chooses. The dialog cannot be passed without a saved file; Cancel leaves the Mac connected for streaming, with Favorites unsynced, and asks again at the next connect.
2. After the export, the laptop's Favorites **replace** the mini's in one request; the mini's prior Favorites are written to `favorites.before-home-sync-<date>.json` in its data directory first.
3. Resume positions at first connect are merged newest-wins (§6.1), no replace.
4. **Import Favorites…** in the control center reads such a file back, newest-wins against what is there.
5. **As built (#242):** no control center yet, so the first-connect dialog opens from the top bar's Home menu (once per connect: a new tab, or connected again after unreachable), and **Export Favorites…** / **Import Favorites…** sit at the bottom of that menu on every Mac, the Home Server included (to read its backup back). Export and the first-connect save use the Finder's "choose file name" dialog through `POST /api/home/first-sync` / `POST /api/favorites/export`; Import uses "choose file" (`POST /api/favorites/import`). The server writes the file itself, so "a saved file" is known before anything is sent. An imported entry's `favoriteAt` is its `favoritedAt`, so it loses to any later star or unstar. The replace stamps every changed row on the Home Server with the replace time, so it beats every earlier star on other Macs; Videos the mini has that the laptop lacks are unstarred too (they are in the backup).

### 6.3 Through a laptop's Library Server

A TV playing from the laptop writes Resume to the laptop like any local write, which goes to the Home Server through the outbox. Nothing special in the TV.

---

## 7. Live stream

Builds tv-spec §3.4, which was specified but never built (`src/server/tv.ts` answers the `live` route with 404), and extends it to re-encode video and to serve Macs.

### 7.1 When

- **Picked quality**: the Player offers **Original** (default, every play), **1080p**, **720p**, **480p**, chosen for one play and never remembered. A quality at or above the Copy's own height is not offered. Original plays the Copy or Fallback directly as today; anything else is a Live stream.
- **Automatic**: a Copy that neither it nor its Fallback suits the player's Playback profile (for example AV1 or 4K on a TV that cannot play it) plays as a Live stream at the profile's largest allowed size. The Playback profile decision gains a video `transcode` result (tv-spec §3.1 never produced it before).
- **Copy mode**: when only the container or audio is wrong, the video is copied, as tv-spec §3.4 specified.

### 7.2 How

- Route `/live/:copyId/index.m3u8?q=orig|1080|720|480` and segments `seg<n>.ts`, the tv-spec §3.4 shape: 10 s segments, a full-length VOD playlist up front, `-ss` before `-i`, encode about 60 s ahead of the last request then pause, prune segments more than 300 s behind, and kill-and-restart at the requested segment for a jump outside the produced range.
- **Encode mode**: `-c:v h264_videotoolbox`, `-vf scale=-2:<h>`, keyframes forced every 10 s so segments align on any restart (`-force_key_frames expr:gte(t,n_forced*10)`). bitrates 8 Mbit/s (1080p), 4 Mbit/s (720p), 1.5 Mbit/s (480p), capped at the source's own; audio AAC 160 kbit/s stereo (the Video's Audio settings are applied by the player as today, not baked in).
- **Two at a time per server.** A stream belongs to the requesting device; that device starting another replaces its own. A third device gets **503** `{ error: "busy", streams: [‹device name›, ‹title›] }` and the player shows "‹server› is busy streaming to ‹devices›". Bypasses the ffmpeg queue and Thumbnail gate (tv-spec §3.4).
- **Nothing cached**: segments in a temp dir deleted when the stream stops, the Library Server turns off, or the process exits. Hard stop kills both.
- **As built (#243)**:
  - Code in `src/server/live/` (`hls.ts` pure: playlist, segment actions, plan, ffmpeg command; `slots.ts` pure; `streams.ts` the processes), `src/shared/liveQuality.ts` (qualities, options, segment starts), wired into the TV listener only (`/live/...`); the Mac side comes with #241 / #244.
  - A **quality is the short edge**, so a portrait 1080×1920 Copy is 1080p and its 720p is 720×1280 (`scale=720:-2`).
  - **Original** on a Live stream is copy mode when the video can go into TS segments as it is (h264 or hevc, not `transcode`), else encode mode at the source's size; both capped at **1080 on the short edge** for the TV (Tizen's HLS cap), so a 4K Copy that needs a Live stream is encoded to 1080p even at Original. A pick at or above the Copy's size is Original (nothing is scaled up).
  - Copy mode copies audio only when TS carries it (aac, ac3, eac3, mp3), else AAC 160k stereo. Copy mode uses `-noaccurate_seek -copyts -start_at_zero`; encode mode seeks exactly and shifts with `-output_ts_offset` (`-copyts` would break the forced-keyframe expression), `-g 100000` so the only keyframes are the forced ones, `format=yuv420p` for 10-bit sources, `-fpsmax 60`. Segments are written as `.tmp` and renamed (`-hls_flags temp_file`), so a `seg<n>.ts` on disk is whole.
  - Bitrates 8 / 4 / 1.5 Mbit/s for a short edge above 720 / above 480 / otherwise, capped at the source's average (size × 8 / duration, audio included), floor 200 kbit/s.
  - A segment request waits when it is the one being encoded or the next; any other missing one restarts the encoder there. The encoder is paused with SIGSTOP once 6 segments past the last request and resumed with SIGCONT. A request for a different Copy or quality from the same device replaces its stream.
  - **Idle**: a stream nobody has asked anything of for 120 s is stopped and its temp dir deleted, so a slot is not held by a TV that left; a paused player's next segment restarts it.
  - **A stopped stream is finished** (#347): a segment request still waiting on it gets a 404 and starts no encoder, and its temp dir is removed again once the encoder has exited. After the app starts quitting, `/live/...` answers 503.
  - The busy answer is `503 { error: "busy", streams: [{ device, title }] }`; the device is the TV's model when known, else its address, and the device key is the requesting address.
  - The scan only takes extensions that are all on the TV table, so a video `copy` decision does not arise from today's library; copy mode is reached through a bad audio codec (video `directplay`).
  - The TV profile's version is **2** (the decision gained video `transcode`), so every Copy is re-judged at the first start.
- **Players**: the TV plays HLS natively (capped at 1080p). The desktop Player uses native HLS when `canPlayType('application/vnd.apple.mpegurl')` answers, else a bundled **hls.js**. Seeking and Keyframe seek over a Live stream snap to segment starts.
- **As built (#244)**:
  - The localhost app now answers `/live/:copyId/...` too (`src/server/api.ts`), from the same `LiveStreams` as the Library Server, so this Mac's own Copies get a quality pick and share the **same two slots** as its TVs and Macs. The localhost app is one device, keyed `localhost` and named by the computer name. Turning the Library Server off still stops every Live stream, the desktop Player's included; its next segment fails and it plays on at Original.
  - Pure parts: `qualityOptions` / `keepQuality` / `qualityLabel` / `hlsMode` / `readBusy` / `busyMessage(streams, server)` in `src/shared/liveQuality.ts`, `liveRoute` in `src/shared/copies.ts` (`/live/:id/…` or `/home/live/:homeId/…`).
  - **Desktop** (`src/web/Player.tsx`, `QualityPicker.tsx`, `hlsPlay.ts`): a Quality menu beside the Copy switcher, shown only when the Copy has a size below it (a 480p-or-smaller or size-unknown Copy shows none). Original plays the Copy or Fallback as before; a lower pick plays `liveRoute` through native HLS or **hls.js 1.7.4** (light build, worker off, bundled into `app.js`, `startPosition` = the current time so the first segment asked for is the one played). A Live stream skips the Fallback wait and the keyframe index (seeks snap to segment starts).
  - A pick asks for the playlist first: a **503 busy** is said in the OSD ("This Mac / The Home Server is busy streaming to ‹device› (‹title›)") and the play goes on unchanged. A Live stream that fails later (hls.js fatal error, or the element's error natively) is asked again: busy or not, it is said and the Copy plays on at **Original** from the same place.
  - Switching Copy (or failing over) keeps the pick when the new Copy offers it, else Original. The pick is React state of one Player mount, so every play, and every other Video, starts at Original.
  - **TV** (`src/tv/Player.tsx`, `zones.ts`): a fourth button, **Quality · ‹pick›**, opens a list like the Copy list (Original, then each size below the Copy's). Enter picks; the busy check comes first, as on the desktop. A Copy that the TV plays as-is plays at a picked quality as a Live stream; a Copy that needs one anyway asks for it at the pick (Original being the automatic size). A busy answer at a pick goes back to Original when the Copy plays as-is.

---

## 8. Download from the Home Server

- `download_item.source` gains `'home'` (migration). A Video On the Home Server shows the download button as today; for it the source is the Home Server, and the download dialog offers the laptop's Roots as the destination, with "Home Server" as the source line instead of a quality choice (the mini's Preferred Copy is fetched as it is).
- The job fetches `/copy/:id?download=1` through the proxy into the queue's temp file, resumes with Range after a drop, checks the size (and the SHA-256 for a hash-identified Video), then moves the file into the chosen Root at **the mini's `rel_path`**. A scan makes it a Copy, and the Video stops being On the Home Server.
- **[proposed]** For a `home_video` (never Shared), the scan's new local Video takes the mini's title, Latin title, Type and Chapters as its own Unshared data; Song and Version pointers to the mini's Local rows are dropped.
- Failure classes added to the Failure report: **Home Server unreachable** (retried when it returns), **disk full**, **size or hash mismatch**.
- Reuses the downloader's queue, dialog, card and Failure report (`docs/downloader-spec.md` §4, §7–§9).
- **As built (#246):**
  - **The index tells where the file is.** The spec said the file goes in "at the mini's `rel_path`", but the home index (§5.1) did not carry it. Each index Copy now has `relPath` (the Home Server's `copy.rel_path`), stored in `home_copy.rel_path`. A Home Server too old to say falls back to the title in the Root's top folder. The path is made safe (no `..`, nothing absolute), and a name already taken in the Root becomes `name (home).ext` rather than overwriting.
  - **Migration 0028** rebuilds `download_item` (the CHECK gains `'home'`, a `home_json` column holds the item's snapshot: the Preferred Copy's id, size, `rel_path`, the Video's SHA-256 if it has one, and for a `home_video` its titles, Type and Chapters), adds `home_copy.rel_path` and drops the stored index ETag so the next fetch brings the new field. A run does not depend on the index staying put.
  - **The card.** An On the Home Server card gets the download button (top right, opposite the server mark). It opens a small dialog: source line "Home Server · name · size" (no quality choice), destination = this Mac's mounted Roots, a note that the file lands at the same place as on the Home Server. It posts `POST /api/downloads/card { videoId, source: "home", destDir }`. The destination must be a Root itself (not a folder inside one), since the file goes to the Home Server's `rel_path` inside it. The bulk dialog is unchanged (it is for yt-dlp sites).
  - **`/copy/:id?download=1`** (§2.3) is the Copy's file as it is, whatever the Playback profile says, `Range`-resumable; refused (403) to a TV and answered 503 `retry-after` while its Root is unmounted. The proxy (§5.4) allows `?download=1` on `/home/copy/:id` and nothing else in the query. The queue calls the proxy function in this process (no loopback hop), so the same allowlist and header rules apply.
  - **The run.** Partial file `downloads/<job>/<item>.part` in the data dir; a drop, a 30 s stall, a 5xx or a short body is "Home Server unreachable": the item waits (`waiting`, retried after 30 s, 1, 2, then every 5 min) and the next attempt continues with `Range: bytes=<size>-` (a `200` restarts from byte 0). After that the size must equal the index's; a Video identified by its bytes also has its SHA-256 checked. Then the file is renamed into the Root (copied when the Root is on another volume) and scanned (`scanFile`). Cancel deletes the partial. No yt-dlp is needed.
  - **Unshared data.** Only for a `home_video` and only for a Video the scan just made (not Shared by a Sync): its title, Latin title (marked manual), Type and Chapters (confirmed, `source = manual`) become the new local Video's own data. The index carries no Song or Version pointers, so "dropped" is automatic. A matched Video keeps its own data.
  - **Failure classes** in the Failure report: "Home Server unreachable" (never terminal), "disk full" (free space is checked before the fetch against what is left to fetch, and `ENOSPC` while writing or moving; it pauses the queue as for yt-dlp), "size mismatch", "hash mismatch" (the file is deleted; Retry starts over); a Copy the Home Server no longer has fails as "unavailable".
  - After the download the Video is no longer On the Home Server (it has an Available Copy), but it still carries `home` and `homeCopies` while the Home Server holds a twin, which is how Preferred Copy (§5.3) can still pick the Home Server's Copy.

---

## 9. When the Home Server cannot be reached

- On a Mac: Videos On the Home Server go back to **Not on this machine**; `home_video` rows hide; Resume and Favorite writes wait in `home_outbox`; a stream already playing pauses with **"Home Server unreachable"**, keeps the Resume position, and offers Retry. Downloads from it wait (§8).
- On a TV: tv-spec §4.3 with the server's name, and the picker (§4.2).

- **As built (#247):**
  - **Connection state** (`HomeServer`, in memory) is the one switch: not connected means the grid gets an empty view (On the Home Server goes back to Not on this machine, `home_video` rows hide, the stored index is kept), `HomeSync.sync` does not flush (the outbox holds; writes still queue), and a Home download backs off to `waiting` (§8). These existed from #240, #242 and #246; #247 added the ways to learn of a drop.
  - **Detection**: the proxy (`proxyHome`) reports "did not answer" (not a tab that gave up) to `markUnreachable`, which flips the state at once. While a Home Server Copy plays the Player also asks `POST /api/home/refresh {health: true}` every 30 s (health only; the index is refetched only when the state was not connected, so a return costs one index fetch and an outbox flush). Each answer is broadcast to the Home menu, so the grid reloads on a drop and on a return.
  - **Pause**: a Home Server Copy that errors (element error, Live stream error) or a failed 30 s check, with the Home Server not answering, **pauses** on "‹name› does not answer" under the title "Home Server unreachable", keeps the position and writes it to Resume (the outbox holds it), and shows Retry. Retry asks health; when it answers the same Copy loads at the kept place and plays on. No automatic resume. **Decision:** a usable Copy on this Mac (any local Copy that is Available and has not failed; Preferred Copy makes that rare while a Home Server Copy plays, but the switcher can pick one) takes over exactly like a broken Copy instead of pausing (`homeDropAction`, `src/shared/copies.ts`). With the Home Server answering, a failing Home Server Copy is a broken Copy as before (next Copy, else "Copy unavailable").
  - **TV**: nothing to build. The shell's drop screen reads "‹name› stopped answering" (`serverName` in `tv/shell/shell.js`, "The Library Server" without a name) and the picker (#245) lists servers by name. The TV Player's own "Lost the Library Server · retrying…" line does not name the server.

---

## 10. Testing

`bun run ci` stays the gate (CI is local-only).

- **Pure functions**: the Tailscale approval decision (§3.1); identity matching (§5.1); the Preferred Copy rule with remote Copies (§5.3); newest-wins merge and outbox ordering (§6.1); Live stream playlist and segment arithmetic, quality options for a given Copy height, and slot arbitration (§7.2).
- **Two servers in one test**: a second companion on another port and data dir (`TUVA_TV_PORT` already exists for tests) as the Home Server, with whois stubbed; covers the index, proxying with Range, Resume and Favorites both ways, first-connect replace, and a download.
- **ffmpeg**: one short fixture through encode mode, checked for segment count and keyframe at each segment start.
- **Real hardware (manual, last)**: the TV finding the mini alone, then the picker with the laptop also serving; the laptop at home and on a phone hotspot at 720p; pulling the TerraMaster mid-session.

---

## 11. Implementation plan

Each a ticket on map [#236](https://github.com/IncoherentThoughts/TuvaVideos/issues/236); dependencies (plan numbers) in brackets.

1. [#237](https://github.com/IncoherentThoughts/TuvaVideos/issues/237) **Library Server rename and health**: code rename, health fields (§2.1), `approved_device` migration (§3). []
2. [#238](https://github.com/IncoherentThoughts/TuvaVideos/issues/238) **Serve on launch**: setting, LaunchAgent and `--background`, caffeinate, drive-unmounted health and TV message (§2.2). [1]
3. [#239](https://github.com/IncoherentThoughts/TuvaVideos/issues/239) **Tailscale approval and remote Allow** (§3.1, §3.2). [1]
4. [#240](https://github.com/IncoherentThoughts/TuvaVideos/issues/240) **Home Server setting and home index**: control center field, `home_copy` / `home_video`, matching, On the Home Server in grids, search and Favorites (§4.1, §5.1, §5.2). [3]
5. [#241](https://github.com/IncoherentThoughts/TuvaVideos/issues/241) **Streaming from the Home Server**: proxy, Preferred Copy rule, keyframes, Audio settings (§5.3, §5.4). [4]
6. [#242](https://github.com/IncoherentThoughts/TuvaVideos/issues/242) **Resume and Favorites follow you**: migrations, `/api/me/*`, outbox, export / import, first-connect replace (§6). [4]
7. [#243](https://github.com/IncoherentThoughts/TuvaVideos/issues/243) **Live stream**: copy and encode modes, two slots, profile `transcode` decision (§7.1 automatic, §7.2). []
8. [#244](https://github.com/IncoherentThoughts/TuvaVideos/issues/244) **Quality picker**: desktop Player and TV, hls.js (§7.1). [5, 7]
9. [#245](https://github.com/IncoherentThoughts/TuvaVideos/issues/245) **TV shell: several servers**: sweep collecting all, picker, side pane switch, reinstall (§4.2). [1]
10. [#246](https://github.com/IncoherentThoughts/TuvaVideos/issues/246) **Download from the Home Server** (§8). [5]
11. [#247](https://github.com/IncoherentThoughts/TuvaVideos/issues/247) **Unreachable states** (§9). [5, 6]
12. [#248](https://github.com/IncoherentThoughts/TuvaVideos/issues/248) **Real-hardware verification** (§10). [all]

1, 7 and 9 can start in parallel; 7 touches only the Live stream and the profile decision.

---

## 12. Later and out of scope

- **Later**: adaptive bitrate (several renditions at once); a remembered per-device quality; HEVC encode for the TV; Favorites import with replace; streaming from a laptop's Library Server to another Mac.
- **Out of scope**: public internet access; any login beyond Tailscale identity and the IP allowlist; other Members connecting to the Home Server; editing through the Home Server; caching transcodes.

---

## 13. Open points for the user

Defaults this draft chose that the grilling did not settle:

1. A **LaunchAgent** for Open at login (§2.2).
2. **Separate `home_copy` / `home_video` tables**, never mixed into the laptop's own rows (§5.1).
3. **The companion proxies** all Home Server traffic for the browser (§5.4).
4. Chapter Favorites keyed by **(Video identity, start time)** (§6.1).
5. Live stream **bitrates** of 8 / 4 / 1.5 Mbit/s (§7.2).
6. A downloaded never-Shared Video **inherits the mini's titles, Type and Chapters** (§8).
7. The mini keeps a **JSON backup of its own Favorites** before the laptop's replace them (§6.2).
