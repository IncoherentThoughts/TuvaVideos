// Per-device Playback profile (docs/tv-spec.md 3, #312): one server, a Samsung and a Google TV. The `tv` answer, `/copy/:id`
// and the Live stream's plan follow the model stored for the device's address; its later requests carry no `X-Tuva-TV`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../src/server/app";
import { loadConfig } from "../src/server/config";
import { planLive } from "../src/server/live/hls";
import { GOOGLE_TV_PROFILE, profileForModel, TV_PROFILE, decideTvPlayback } from "../src/shared/playbackProfile";

const base = mkdtempSync(join(tmpdir(), "tuva-gtv-"));
const localDir = join(base, "local");
mkdirSync(localDir, { recursive: true });
let app: App;
let local = "";
let ffmpeg = "";
let ffprobe = "";
const SAMSUNG = "10.77.0.2";
const GOOGLE = "10.77.0.3";
const GOOGLE_MODEL = "Google TV Acme One";
const files = { hevc: "Hevc [hhhhhhhhhhh].mkv", h264: "Remux [iiiiiiiiiii].mkv", mp4: "Plain [jjjjjjjjjjj].mp4" };
const ids: Record<keyof typeof files, number> = { hevc: 0, h264: 0, mp4: 0 };

async function run(bin: string, ...args: string[]): Promise<string> {
  const p = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
  return out;
}
const tv = (ip: string, path: string, headers?: Record<string, string>) => app.tv.fetch(new Request(`http://tv${path}`, { headers }), ip);
const tvOfCopy = async (ip: string, id: number) => ((await (await tv(ip, `/api/copies/${id}`)).json()) as { tv: { decision: unknown; order: string } }).tv;

/** `codec_name` of each stream of the first Live segment `ip` gets for the Copy. */
async function liveCodecs(ip: string, id: number): Promise<string[]> {
  expect((await tv(ip, `/live/${id}/index.m3u8?q=orig`)).status).toBe(200);
  const res = await tv(ip, `/live/${id}/seg0.ts?q=orig`);
  expect(res.status).toBe(200);
  const file = join(base, "seg.ts");
  await Bun.write(file, await res.arrayBuffer());
  const out = await run(ffprobe, "-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", file);
  return [...new Set(out.split(/[\s,]+/).filter(Boolean))].sort();
}

beforeAll(async () => {
  const cfg = loadConfig({ TUVA_DATA_DIR: join(base, "data"), TUVA_PORT: "0", TUVA_TV_PORT: "0", TUVA_NO_OPEN: "1", TUVA_LOCAL_ROOT: localDir });
  ffmpeg = cfg.ffmpeg;
  ffprobe = cfg.ffprobe;
  const lav = ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=12", "-f", "lavfi", "-i", "sine=duration=12"];
  await run(ffmpeg, ...lav, "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "ac3", join(localDir, files.hevc));
  await run(ffmpeg, ...lav, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", join(localDir, files.h264));
  await run(ffmpeg, ...lav, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", join(localDir, files.mp4));
  app = await startApp(cfg);
  local = `http://localhost:${app.server.port}`;
  await app.scanner.requestAll();
  await app.scanner.whenIdle();
  for (const k of Object.keys(files) as (keyof typeof files)[]) ids[k] = (app.db.query("SELECT id FROM copy WHERE rel_path = ?").get(files[k]) as { id: number }).id;
  expect(app.tv.start()).toEqual({ ok: true });
  // as the shell's discovery does: refused with its model, then approved on the Mac
  for (const [ip, model] of [[SAMSUNG, "Samsung 85R85H"], [GOOGLE, GOOGLE_MODEL]] as const) {
    expect((await tv(ip, "/api/videos", { "x-tuva-tv": model })).status).toBe(403);
    expect(app.tv.approve(ip)).toBe(true);
  }
}, 90_000);

afterAll(async () => {
  await app.stop();
  rmSync(base, { recursive: true, force: true });
});

describe("the Google TV profile", () => {
  test("is chosen by the model", () => {
    expect(profileForModel(GOOGLE_MODEL)).toBe(GOOGLE_TV_PROFILE);
    for (const m of ["Samsung 85R85H", "LG OLED", "", null, undefined]) expect(profileForModel(m)).toBe(TV_PROFILE);
  });

  test("plays the library's MKV codecs as they are, but not E-AC3 (silent in the WebView) or HEVC", () => {
    const mkv = (videoCodec: string, audioCodec: string) => {
      const d = decideTvPlayback({ ext: "mkv", videoCodec, audioCodec, width: 1920, height: 1080, frameRate: 60 }, GOOGLE_TV_PROFILE);
      return [d.video, d.audio];
    };
    for (const v of ["h264", "vp9", "av1"]) for (const a of ["aac", "opus"]) expect(mkv(v, a)).toEqual(["directplay", "directplay"]);
    expect(mkv("vp9", "eac3")).toEqual(["directplay", "transcode"]);
    expect(mkv("hevc", "aac")).toEqual(["transcode", "directplay"]);
  });

  test("never copies HEVC, AC3, EAC3 or Opus into a segment", () => {
    for (const [ext, videoCodec, audioCodec, mode, audio] of [
      ["mkv", "hevc", "aac", "encode", "aac"],
      ["mkv", "h264", "ac3", "copy", "aac"],
      ["mkv", "h264", "eac3", "copy", "aac"],
      ["mkv", "h264", "opus", "copy", "aac"],
      ["mkv", "h264", "mp3", "copy", "aac"], // not measured in an MKV, so not trusted from one
      ["ts", "h264", "mp3", "copy", "copy"],
    ] as const) {
      const decision = decideTvPlayback({ ext, videoCodec, audioCodec, width: 1920, height: 1080, frameRate: 25 }, GOOGLE_TV_PROFILE);
      const plan = planLive({ durationS: 30, width: 1920, height: 1080, videoCodec, audioCodec, sizeBytes: 1_000_000, decision }, "orig", 1080, GOOGLE_TV_PROFILE);
      expect([ext, videoCodec, audioCodec, plan.mode, plan.audio]).toEqual([ext, videoCodec, audioCodec, mode, audio]);
    }
  });

  test("the Copy's tv answer differs per device, on header-less requests and in the lists", async () => {
    expect((await tvOfCopy(SAMSUNG, ids.hevc)).order).toBe("file");
    expect(await tvOfCopy(GOOGLE, ids.hevc)).toMatchObject({ order: "live", decision: { video: "transcode" } });
    expect((await tvOfCopy(GOOGLE, ids.h264)).order).toBe("file");
    expect((await tvOfCopy(GOOGLE, ids.mp4)).order).toBe("file");
    const orders = async (ip: string) => {
      const videos = (await (await tv(ip, "/api/videos")).json()) as { copies: { id: number; tv: { order: string } }[] }[];
      return videos.flatMap((v) => v.copies).find((c) => c.id === ids.hevc)!.tv.order;
    };
    // asked for at once, so neither answer takes the other's profile
    expect(await Promise.all([orders(GOOGLE), orders(SAMSUNG), orders(GOOGLE)])).toEqual(["live", "file", "live"]);
    // the browser still sees the stored (Samsung/LG) answer
    expect(((await (await fetch(`${local}/api/copies/${ids.hevc}`)).json()) as { tv: { order: string } }).tv.order).toBe("file");
  });

  test("/copy/:id: the MKV HEVC AC3 file for the Samsung, a Live stream for the Google TV", async () => {
    const own = await tv(SAMSUNG, `/copy/${ids.hevc}`);
    expect(own.status).toBe(200);
    expect(new Uint8Array(await own.arrayBuffer())).toEqual(new Uint8Array(readFileSync(join(localDir, files.hevc))));
    // the scan-made browser Fallback of this Copy is HEVC too, which the Google TV does not play either
    const no = await tv(GOOGLE, `/copy/${ids.hevc}`);
    expect(no.status).toBe(409);
    expect(await no.json()).toMatchObject({ order: "live", live: `/live/${ids.hevc}/index.m3u8?q=orig` });
    expect((await tv(GOOGLE, `/copy/${ids.mp4}`)).status).toBe(200);
  });

  test("the Live stream re-encodes HEVC to h264 with AAC for the Google TV", async () => {
    expect(await liveCodecs(GOOGLE, ids.hevc)).toEqual(["aac", "h264"]);
    expect(await liveCodecs(SAMSUNG, ids.hevc)).toEqual(["ac3", "hevc"]);
  }, 60_000);

  test("a stream made for another profile at the same address is not reused", async () => {
    expect(await liveCodecs(GOOGLE, ids.hevc)).toEqual(["aac", "h264"]);
    // the address is now a Samsung's: its header replaces the stored model at once
    await tv(GOOGLE, "/api/videos", { "x-tuva-tv": "Samsung 85R85H" });
    expect(await liveCodecs(GOOGLE, ids.hevc)).toEqual(["ac3", "hevc"]);
    await tv(GOOGLE, "/api/videos", { "x-tuva-tv": GOOGLE_MODEL });
    expect((await tvOfCopy(GOOGLE, ids.hevc)).order).toBe("live");
  }, 60_000);
});
