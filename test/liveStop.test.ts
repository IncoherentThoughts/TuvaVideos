// A stopped Live stream is finished (home-server-spec 7.2): a segment request still waiting starts no encoder and gets
// an answer at once, and the temp dir goes. A fake encoder records each start and then makes nothing, so every request
// is still waiting when the stream stops.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveStreams, type LiveDeps } from "../src/server/live/streams";

let base = "";
let started = "";
let live: LiveStreams;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "tuva-stop-live-"));
  started = join(base, "started");
  writeFileSync(started, "");
  const ffmpeg = join(base, "encoder.sh");
  writeFileSync(ffmpeg, `#!/bin/sh\necho $$ >> '${started}'\nexec sleep 30\n`);
  chmodSync(ffmpeg, 0o755);
  const db = new Database(":memory:");
  db.run("CREATE TABLE videos (id TEXT, title TEXT)");
  db.run("CREATE TABLE copy (id INTEGER, video_id TEXT, root_id INTEGER, rel_path TEXT, size INTEGER, duration_s REAL, video_codec TEXT, audio_codec TEXT, width INTEGER, height INTEGER, r_frame_rate TEXT, missing_since TEXT)");
  db.run("INSERT INTO videos VALUES ('v', 'Test')");
  db.run("INSERT INTO copy VALUES (1, 'v', 1, 'a.mkv', 1000000, 600, 'mpeg4', 'aac', 1280, 720, '25/1', NULL)");
  const roots = { get: () => ({ path: base }), isAvailable: () => true } as unknown as LiveDeps["roots"];
  live = new LiveStreams({ db, roots, ffmpeg, tmpRoot: base });
});

afterEach(() => {
  live.stopAll();
  rmSync(base, { recursive: true, force: true });
});

const get = (path: string, signal?: AbortSignal) => live.serve(new Request(`http://tv/live/1/${path}`, { signal }), "tv", "TV");
const pids = () => readFileSync(started, "utf8").split("\n").filter(Boolean).map(Number);
const dirs = () => readdirSync(base).filter((d) => d.startsWith("tuva-live-"));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(what: () => boolean) {
  const end = Date.now() + 3000;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}
/** A segment request left waiting on a running encoder. */
async function waiting() {
  const res = get("seg0.ts?q=720");
  await until(() => pids().length === 1);
  return { res };
}

const stops: [string, () => unknown][] = [
  ["the server turning off", () => live.stopAll()],
  ["the device's stream being stopped", () => live.stop("tv")],
  ["another quality replacing it", () => get("index.m3u8?q=480")],
  ["the app quitting", () => live.close()],
];

describe("a stopped Live stream", () => {
  for (const [how, stop] of stops)
    test(`${how}: the waiting request is answered, no encoder starts again, the temp dir goes`, async () => {
      const { res } = await waiting();
      const dir = live.streams()[0]!.tempDir!;
      const t = Date.now();
      await stop();
      expect((await res).status).toBe(404);
      expect(Date.now() - t).toBeLessThan(2000);
      await Bun.sleep(300);
      expect(pids()).toHaveLength(1);
      await until(() => !alive(pids()[0]!));
      expect(existsSync(dir)).toBe(false);
      expect(dirs()).toHaveLength(0);
    });

  test("the same Copy and quality starts afresh right after a stop", async () => {
    const old = await waiting();
    live.stop("tv");
    const abort = new AbortController();
    const res = get("seg0.ts?q=720", abort.signal);
    expect((await old.res).status).toBe(404);
    await until(() => pids().length === 2);
    expect(alive(pids()[1]!)).toBe(true);
    expect(dirs()).toHaveLength(1);
    abort.abort();
    expect((await res).status).toBe(499);
  });

  test("a request already cut off starts no encoder", async () => {
    expect((await get("seg0.ts?q=720", AbortSignal.abort())).status).toBe(499);
    await Bun.sleep(100);
    expect(pids()).toHaveLength(0);
    expect(dirs()).toHaveLength(0);
  });

  test("after the app quits nothing starts a stream", async () => {
    live.close();
    expect((await get("index.m3u8?q=720")).status).toBe(503);
    expect((await get("seg0.ts?q=720")).status).toBe(503);
    expect(live.streams()).toHaveLength(0);
    expect(pids()).toHaveLength(0);
  });
});
