# TuvaVideos for Google TV

A sideloaded Android app: one full-screen WebView that opens the TV shell (`tv/shell/`, copied into the APK) from
`file:///android_asset/`. The shell finds the Library Server and loads the UI from it, so **UI changes need no
reinstall**; changes in `tv/shell/` or this folder do.

| File | Job |
|---|---|
| `AndroidManifest.xml`, `res/` | TV launcher entry and banner, no touchscreen, cleartext HTTP on the LAN, landscape |
| `java/.../MainActivity.java` | the WebView (1920 px layout, autoplay, web debugging), key forwarding, pause when hidden |
| `java/.../KeyMap.java` | Android key codes to the codes of `src/tv/keys.ts`; a test compares them |
| `java/.../Bridge.java` | `window.TuvaAndroid`: `ip()`, `model()`, `exit()`, `keepScreenOn(on)` |

## Install

Needs the Android SDK (platform 34, build-tools 34.0.0, platform-tools) in `~/Library/Android/sdk` or `ANDROID_HOME`,
and a JDK. No Gradle.

On the TV, once: Settings, System, About, press **Android TV OS build** seven times; then Settings, System, Developer
options, switch **USB debugging** on. Note the TV's IP address (Settings, Network). The first connect asks on the TV
to allow this computer.

```bash
bun run gtv-install <tv-ip>      # build, sign, connect, install, launch
bun run gtv-install --build-only # stop at tv/android/build/TuvaVideos.apk
```

A TV that only offers **Wireless debugging** needs `adb pair <ip>:<pairing port>` first, then pass `<ip>:<port>`.

## Signing key

Made on the first build in `~/.tuvavideos-android/` (`release.p12` and `release.pass`), outside the repo, and never
overwritten. Back that folder up: the TV only takes an update signed with the same key, else the app has to be
uninstalled first.
