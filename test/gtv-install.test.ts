import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { adbTarget, installSteps, shellAssets, signingKey } from "../scripts/gtv-install.ts"
import { TV_KEYS } from "../src/tv/keys.ts"

const keyMap = await Bun.file(new URL("../tv/android/java/local/tuvavideos/tuvatv/KeyMap.java", import.meta.url)).text()
const mapped = [...keyMap.matchAll(/^\s*add\(KeyEvent\.(KEYCODE_\w+), "([^"]+)", (\d+)\);$/gm)].map((m) => ({ android: m[1]!, name: m[2]!, code: Number(m[3]) }))

test("every Android key maps to a TV_KEYS name with its code", () => {
  // every add( call but the declaration was read, so none escapes the comparison
  expect(mapped.length).toBe(keyMap.match(/\badd\(/g)!.length - 1)
  for (const m of mapped) expect({ name: m.name, code: m.code }).toEqual({ name: m.name, code: TV_KEYS.find((k) => k.name === m.name)?.code ?? -1 })
  expect(new Set(mapped.map((m) => m.android)).size).toBe(mapped.length)
})

test("every TV key but Exit has an Android key; volume, Home and power stay with the system", () => {
  const names = new Set(mapped.map((m) => m.name))
  expect(TV_KEYS.filter((k) => !names.has(k.name)).map((k) => k.name)).toEqual(["Exit"])
  expect(mapped.filter((m) => /VOLUME|MUTE|HOME|POWER/.test(m.android))).toEqual([])
  expect(mapped.find((m) => m.android === "KEYCODE_BACK")?.name).toBe("Back")
  expect(mapped.find((m) => m.android === "KEYCODE_DPAD_CENTER")?.name).toBe("Enter")
})

test("the APK gets the shell's page, not the other TVs' packaging or tv.json", () => {
  const names = ["index.html", "shell.js", "shell.css", "keys.js", "discovery.js", "symbols-shapes.woff2", "tv.json", "tv.example.json",
    "config.xml", "appinfo.json", "icon.png", "README.md", "TuvaTV.wgt", ".gitignore"]
  expect(shellAssets(names)).toEqual(["discovery.js", "index.html", "keys.js", "shell.css", "shell.js", "symbols-shapes.woff2"])
})

test("a TV address is connected to on 5555; an emulator serial is used as it is", () => {
  expect(adbTarget("10.0.0.2")).toEqual({ serial: "10.0.0.2:5555", connect: true })
  expect(adbTarget("10.0.0.2:41000").serial).toBe("10.0.0.2:41000")
  expect(installSteps("adb", "emulator-5554", "a.apk").map((s) => s.label)).toEqual(["install", "launch"])
})

test("adb's failures that exit 0 are caught", () => {
  const [connect, install, launch] = installSteps("adb", "10.0.0.2", "a.apk")
  expect(connect!.ok!("connected to 10.0.0.2:5555")).toBe(true)
  expect(connect!.ok!("already connected to 10.0.0.2:5555")).toBe(true)
  expect(connect!.ok!("failed to connect to 10.0.0.2:5555")).toBe(false)
  expect(connect!.ok!("failed to authenticate to 10.0.0.2:5555")).toBe(false)
  expect(install!.ok!("Performing Streamed Install\nSuccess")).toBe(true)
  expect(install!.ok!("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]")).toBe(false)
  expect(launch!.ok!("Starting: Intent { cmp=local.tuvavideos.tuvatv/.MainActivity }")).toBe(true)
  expect(launch!.ok!("Error type 3\nError: Activity class does not exist.")).toBe(false)
})

test("an existing signing key is kept, and never replaced when its password is gone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuva-key-"))
  try {
    writeFileSync(join(dir, "release.p12"), "existing")
    await expect(signingKey(dir)).rejects.toThrow("not replaced")
    writeFileSync(join(dir, "release.pass"), "x")
    await signingKey(dir)
    expect(await Bun.file(join(dir, "release.p12")).text()).toBe("existing")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
