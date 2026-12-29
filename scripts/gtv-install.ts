// bun run gtv-install <tv-ip> | --build-only
// Builds the Google TV app (tv/android/, a WebView around tv/shell/) with the Android SDK's own tools (no Gradle),
// signs it, and installs and launches it over adb. See tv/android/README.md.
//   <tv-ip>       the TV's address, with :port if it is not 5555; an emulator serial (emulator-5554) also works
//   --build-only  stop at tv/android/build/TuvaVideos.apk
// The SDK is read from ANDROID_HOME, else ~/Library/Android/sdk. The signing key is made once in
// ~/.tuvavideos-android (TUVA_ANDROID_KEY_DIR overrides) and never overwritten: the TV only accepts an update signed
// with the key of the installed app.
import { randomBytes } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { renderKeysJs } from "./tv-install.ts"

const ROOT = resolve(import.meta.dir, "..")
const SHELL_DIR = join(ROOT, "tv/shell")
const APP_DIR = join(ROOT, "tv/android")
const BUILD_DIR = join(APP_DIR, "build")
export const APK = join(BUILD_DIR, "TuvaVideos.apk")
const PACKAGE = "local.tuvavideos.tuvatv" // tv/android/AndroidManifest.xml
const MIN_SDK = "29"
const TARGET_SDK = "34"

export class StepFailed extends Error {}

type Step = { label: string; cmd: string[]; ok?: (out: string) => boolean; hint?: string }

async function run(step: Step): Promise<void> {
  console.log(`\n$ ${step.cmd.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`)
  const p = Bun.spawn(step.cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" })
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const out = (o + e).trim()
  if (out) console.log(out)
  const code = await p.exited
  if (code !== 0 || (step.ok && !step.ok(out))) {
    throw new StepFailed(`gtv-install stopped at "${step.label}" (exit ${code}).${step.hint ? ` ${step.hint}` : ""}`)
  }
}

/** The shell's files that go into the APK: the page and what it loads, not the Samsung or LG packaging or tv.json. */
export function shellAssets(names: string[]): string[] {
  return names.filter((n) => !n.startsWith(".") && /\.(html|js|css|woff2)$/.test(n)).sort()
}

/** Where adb finds the TV: an emulator serial as it is, else ip:port (5555 unless given). */
export function adbTarget(arg: string): { serial: string; connect: boolean } {
  if (/^emulator-\d+$/.test(arg)) return { serial: arg, connect: false }
  return { serial: arg.includes(":") ? arg : `${arg}:5555`, connect: true }
}

export function installSteps(adb: string, arg: string, apk: string): Step[] {
  const { serial, connect } = adbTarget(arg)
  const steps: Step[] = []
  if (connect) {
    steps.push({
      label: "connect",
      cmd: [adb, "connect", serial],
      // adb exits 0 when it cannot connect
      ok: (o) => /connected to/i.test(o) && !/failed|unable|cannot/i.test(o),
      hint: "Is debugging switched on on the TV, and did you allow this computer on its screen? See tv/android/README.md.",
    })
  }
  steps.push(
    {
      label: "install",
      cmd: [adb, "-s", serial, "install", "-r", apk],
      ok: (o) => /^Success$/m.test(o),
      hint: "INSTALL_FAILED_UPDATE_INCOMPATIBLE means another key signed the installed app: uninstall it on the TV first.",
    },
    {
      label: "launch",
      cmd: [adb, "-s", serial, "shell", "am", "start", "-n", `${PACKAGE}/.MainActivity`],
      ok: (o) => !/^Error/m.test(o),
    },
  )
  return steps
}

/** The signing key, made on first use. An existing keystore is never touched. */
export async function signingKey(dir: string): Promise<{ keystore: string; passFile: string }> {
  const keystore = join(dir, "release.p12")
  const passFile = join(dir, "release.pass")
  if (existsSync(keystore)) {
    if (!existsSync(passFile)) throw new StepFailed(`${keystore} exists but ${passFile} is missing. Restore it; the key is not replaced.`)
    return { keystore, passFile }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!existsSync(passFile)) writeFileSync(passFile, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600, flag: "wx" })
  await run({
    label: "keytool",
    // the password is read from the file, so it is in no argument list and no output
    cmd: ["keytool", "-genkeypair", "-keystore", keystore, "-storetype", "PKCS12", "-storepass:file", passFile,
      "-alias", "tuvavideos", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000", "-dname", "CN=TuvaVideos"],
  })
  chmodSync(keystore, 0o600)
  console.log(`\nNew signing key in ${dir}. Back that folder up: updates must be signed with the same key.`)
  return { keystore, passFile }
}

function sdkTools() {
  const sdk = process.env.ANDROID_HOME || join(homedir(), "Library/Android/sdk")
  const bt = join(sdk, "build-tools/34.0.0")
  const tools = {
    androidJar: join(sdk, "platforms/android-34/android.jar"),
    aapt2: join(bt, "aapt2"),
    d8: join(bt, "d8"),
    zipalign: join(bt, "zipalign"),
    apksigner: join(bt, "apksigner"),
    adb: join(sdk, "platform-tools/adb"),
  }
  for (const f of Object.values(tools)) {
    if (!existsSync(f)) throw new StepFailed(`Missing ${f}. The Android SDK needs platform 34, build-tools 34.0.0 and platform-tools (set ANDROID_HOME).`)
  }
  return tools
}

const filesUnder = (dir: string, ext: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(ext)).map((f) => join(dir, f))

async function build(tools: ReturnType<typeof sdkTools>): Promise<void> {
  rmSync(BUILD_DIR, { recursive: true, force: true })
  const [assets, gen, classes, dex] = ["assets", "gen", "classes", "dex"].map((d) => join(BUILD_DIR, d))
  for (const d of [assets, gen, classes, dex]) mkdirSync(d, { recursive: true })
  for (const f of shellAssets(readdirSync(SHELL_DIR))) copyFileSync(join(SHELL_DIR, f), join(assets, f))
  writeFileSync(join(assets, "keys.js"), renderKeysJs())

  const resZip = join(BUILD_DIR, "res.zip")
  const unsigned = join(BUILD_DIR, "unsigned.apk")
  const aligned = join(BUILD_DIR, "aligned.apk")
  await run({ label: "resources", cmd: [tools.aapt2, "compile", "--dir", join(APP_DIR, "res"), "-o", resZip] })
  await run({
    label: "link",
    cmd: [tools.aapt2, "link", "-o", unsigned, "-I", tools.androidJar, "--manifest", join(APP_DIR, "AndroidManifest.xml"),
      "--java", gen, "-A", assets, "--min-sdk-version", MIN_SDK, "--target-sdk-version", TARGET_SDK,
      "--version-code", "1", "--version-name", "1.0", resZip],
  })
  const sources = [...filesUnder(join(APP_DIR, "java"), ".java"), ...filesUnder(gen, ".java")]
  // -parameters: build-tools 34 d8 crashes on the nameless MethodParameters that JDK 21+ writes for inner classes
  await run({ label: "javac", cmd: ["javac", "--release", "11", "-parameters", "-encoding", "UTF-8", "-classpath", tools.androidJar, "-d", classes, ...sources] })
  await run({
    label: "d8",
    cmd: [tools.d8, "--release", "--min-api", MIN_SDK, "--lib", tools.androidJar, "--output", dex, ...filesUnder(classes, ".class")],
  })
  await run({ label: "add dex", cmd: ["zip", "-j", "-q", unsigned, join(dex, "classes.dex")] })
  await run({ label: "zipalign", cmd: [tools.zipalign, "-f", "-p", "4", unsigned, aligned] })
  const key = await signingKey(process.env.TUVA_ANDROID_KEY_DIR || join(homedir(), ".tuvavideos-android"))
  await run({
    label: "sign",
    cmd: [tools.apksigner, "sign", "--ks", key.keystore, "--ks-pass", `file:${key.passFile}`, "--v4-signing-enabled", "false", "--out", APK, aligned],
  })
  await run({ label: "verify", cmd: [tools.apksigner, "verify", APK] })
}

async function main() {
  const args = process.argv.slice(2)
  const buildOnly = args.includes("--build-only")
  const target = args.find((a) => !a.startsWith("-"))
  if (!buildOnly && !target) {
    console.error("Usage: bun run gtv-install <tv-ip> | --build-only")
    process.exit(1)
  }
  const tools = sdkTools()
  await build(tools)
  console.log(`\nBuilt ${APK}`)
  if (buildOnly) return
  for (const step of installSteps(tools.adb, target!, APK)) await run(step)
  console.log("\nInstalled and launched TuvaVideos on the TV.")
}

if (import.meta.main) {
  try {
    await main()
  } catch (e) {
    console.error(`\n${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
