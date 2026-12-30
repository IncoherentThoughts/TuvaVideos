# Google TV app: plan and tickets

Goal: a sideloaded Android app that runs the existing TV shell (`tv/shell/`) and the live-loaded UI (`src/tv/`) on a
Google TV, with sound, the remote, and every Copy either playing as-is or through a Live stream.

## Decisions

1. **A WebView around the existing shell.** The APK packages `tv/shell/` and opens it from `file:///android_asset/`.
   Its Origin is then `null`, which the Library Server already accepts for LG. UI updates still need no reinstall.
2. **No Gradle, no Android Studio.** One small Java app, built by a bun script with `aapt2`, `javac`, `d8`, `zipalign`
   and `apksigner`. The SDK (platform 34, build-tools 34.0.0, `adb`) is already in `~/Library/Android/sdk`, and `javac`
   is installed.
3. **Android sends the key codes the UI already knows.** The app catches Back, OK, media, channel and colour keys and
   dispatches `keydown`/`keyup` with the codes in `src/tv/keys.ts`, so the key table does not change.
4. **The server picks the Playback profile per device.** The shell's `X-Tuva-TV` header starts with `Google TV`; the
   server already stores it in `approved_device.model`. No migration. Samsung and LG keep `TV_PROFILE`.
5. **Start with a cautious profile, widen it after measuring the TV.** A Copy outside it goes through a Live stream.
6. **A native player (Media3/ExoPlayer) is not in this plan.** Add it only if ticket 6 shows WebView playback is not
   good enough.

## Bridge contract (tickets 1 and 2 both build to this)

`window.TuvaAndroid`, added with `addJavascriptInterface`:

| Method | Returns / does |
|---|---|
| `ip()` | the TV's IPv4 address, or `""` |
| `model()` | `Google TV <manufacturer> <model>` |
| `exit()` | finishes the activity |
| `keepScreenOn(on: boolean)` | sets or clears `FLAG_KEEP_SCREEN_ON`, on the UI thread |

## Order

| Stage | Tickets | Runs |
|---|---|---|
| 1 | 1, 2, 3, 4 | in parallel; no two touch the same file |
| 2 | 5 | after 1–4 are merged |
| 3 | 6 | after 5; needs the owner at the TV |

---

## Ticket 1: Android wrapper app and `bun run gtv-install`

**Files:** `tv/android/` (new), `scripts/gtv-install.ts` (new), its test (new), `package.json`, `.gitignore`.

- Manifest: `LEANBACK_LAUNCHER`, a TV banner, touchscreen not required, `INTERNET` and `ACCESS_NETWORK_STATE`,
  cleartext HTTP allowed (the server is plain HTTP on the LAN), landscape, minSdk 29, targetSdk 34.
- One activity with a full-screen WebView: JavaScript and DOM storage on, playback without a user gesture, a
  1920-px-wide layout, web debugging on. Pause the WebView when the app is hidden.
- The bridge above, and key forwarding per decision 3, including `repeat` for held keys. Volume, Home and power stay
  with the system.
- `gtv-install <tv-ip>`: copies the shell assets (regenerating `keys.js` with `renderKeysJs`), builds, signs, runs
  `adb connect`, installs and launches. `--build-only` stops at the APK. The signing key lives outside the repo.

**Done when:** `--build-only` makes an APK that `apksigner verify` accepts, the key mapping is tested against
`TV_KEYS`, and `bun run ci` passes.

## Ticket 2: Shell and UI use the Android bridge

**Files:** `tv/shell/shell.js`, `src/tv/screenSaver.ts`, `test/tv-shell.test.ts`, a screensaver test.

- `localIp()`, `model()` and `exitApp()` use `window.TuvaAndroid` when present.
- `holdScreenSaver()` calls `keepScreenOn()`.
- The "browser too old" message mentions updating Android System WebView on Google TV.
- Check that every colour-key action can also be reached with the arrows and OK, since many Google TV remotes have no
  colour keys. List any gap in the ticket; do not redesign the Player.

**Done when:** tests cover the bridge being present and absent, and Samsung and LG behaviour is unchanged.

## Ticket 3: Per-device Playback profile on the server

**Files:** `src/shared/playbackProfile.ts`, `src/server/api.ts`, `src/server/live/streams.ts`, `src/server/tv.ts`,
`src/server/tvRequest.ts`, server tests.

- Add `GOOGLE_TV_PROFILE`. Starting point: mp4/m4v/mov with h264, vp9 or av1 and aac, mp3 or opus; webm with vp9 or
  av1 and opus or vorbis. MKV, HEVC, AC3 and EAC3 go through a Live stream until ticket 6 measures them.
- Mark each TV request with its profile, chosen from the stored model.
- Use that profile in all three places that assume `TV_PROFILE` today: the Copy's `tv` decision and order, `/copy/:id`,
  and the Live stream's plan. Google TV decisions are computed per request; the stored `tv_playback` stays Samsung/LG.
- The Live stream must not copy HEVC into its segments for Google TV: re-encode it to h264.

**Done when:** tests show one MKV/HEVC/AC3 Copy playing directly for a Samsung and through a Live stream for a Google TV
on the same server, and existing TV tests pass unchanged.

## Ticket 4: Live streams through hls.js on Google TV

**Files:** `src/tv/playbackLive.ts`, `src/web/hlsPlay.ts` (only if it must be shared), a test.

- The TV UI hands the playlist straight to `<video>`, relying on the TV's own HLS. Do not rely on that in WebView: use
  the `hls.js` player the browser app already has when `window.TuvaAndroid` is present. Samsung and LG keep native HLS.
- `stop()` must destroy the hls.js instance; fatal errors must reach the Player's existing error path.

**Done when:** tests cover the choice, stopping and a fatal error, and the size added to `/tv.js` is reported.

## Ticket 5: Run it end to end in the emulator, then document it

**Blocked by:** 1, 2, 3, 4. **Files:** `docs/tv-spec.md`, `tv/shell/README.md`, plus fixes for what it finds.

- Install on an Android 34 emulator. It reaches the Mac at `10.0.2.2`, so the server needs `TUVA_TV_LOOPBACK=1`.
- Check: discovery by typed address, approval, Home, Search, every Back path, exit, one direct-play Copy, one Live
  stream, seek, Resume, and the screen staying on. Keep audio muted.
- Document setup, install and the profile.

**Limits:** the installed emulator image is a tablet, not a TV, so it cannot prove launcher placement, the real remote
or hardware codecs. The server must run on its default ports, so the owner's running app has to stop during this test.

## Ticket 6: On the real TV (owner needed)

**Blocked by:** 5.

1. Owner: Settings › System › About › press OK on the build number 7 times, then turn on USB or network debugging in
   Developer options, and accept the prompt from the Mac.
2. Install with `bun run gtv-install <tv-ip>`.
3. Check the launcher tile, network sweep, approval, every remote button, sound, saved Audio settings, and 20 minutes of
   playback without the screensaver.
4. Play one sample of each container/codec pair in the library, at 1080p and 4K. Widen `GOOGLE_TV_PROFILE` to match.
5. Decide whether WebView playback is good enough or a native player is worth a new plan.

**Done when:** the profile matches what the TV really plays and the owner accepts it from the couch.
