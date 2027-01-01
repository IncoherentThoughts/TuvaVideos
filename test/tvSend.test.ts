// Send to TV (docs/tv-spec.md 12): the long poll and what counts as connected, the names and the id translation, the TV
// app's poll loop and stack, and the routes of a real Library Server and localhost app, with a second pair as the Home
// Server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../src/server/app";
import { loadConfig } from "../src/server/config";
import { nameTvs, SendToTv, tvShortName } from "../src/server/sendToTv";
import { TvServer } from "../src/server/tv";
import { parseTvPlay, TvSends } from "../src/server/tvSend";
import type { SendToTvDto } from "../src/shared/types";
import { ApiError } from "../src/tv/data";
import { makeEntry, openSent, type Entry } from "../src/tv/nav";
import { OLD_SERVER_MS, pollSends } from "../src/tv/sendPoll";
import { insertCopy, insertVideo, V } from "./helpers/seed";

const play = (n: number, startS: number | null = null) => ({ videoId: V(n), startS });

describe("the long poll", () => {
  const sends = () => new TvSends({ holdMs: 60, graceMs: 40, ttlMs: 30 });

  test("holds, then answers null; a send answers a held poll at once", async () => {
    const s = sends();
    expect(s.connected("a")).toBe(false);
    expect(s.send("a", play(1))).toBe(false);
    expect(await s.poll("a")).toBeNull();
    const p = s.poll("a");
    expect(s.connected("a")).toBe(true);
    expect(s.send("a", play(1, 12))).toBe(true);
    expect(await p).toEqual(play(1, 12));
  });

  test("connected for a grace after the last poll ended, then not", async () => {
    const s = sends();
    await s.poll("a");
    expect(s.connected("a")).toBe(true);
    await Bun.sleep(60);
    expect(s.connected("a")).toBe(false);
    expect(s.send("a", play(1))).toBe(false);
  });

  test("between two polls the newest send waits for the next one, and expires", async () => {
    const s = new TvSends({ holdMs: 20, graceMs: 200, ttlMs: 40 });
    await s.poll("a");
    s.send("a", play(1));
    s.send("a", play(2));
    expect(await s.poll("a")).toEqual(play(2));
    expect(await s.poll("a")).toBeNull();
    s.send("a", play(3));
    await Bun.sleep(60);
    expect(await s.poll("a")).toBeNull();
  });

  test("a second poll releases the first and gets the send; each TV has its own", async () => {
    const s = sends();
    const first = s.poll("a");
    const other = s.poll("b");
    const second = s.poll("a");
    expect(await first).toBeNull();
    s.send("a", play(1));
    expect(await second).toEqual(play(1));
    expect(await other).toBeNull();
  });

  test("a hang-up and clear() release the poll; a dead request takes no send", async () => {
    const s = new TvSends({ holdMs: 10_000, graceMs: 200, ttlMs: 200 });
    const gone = new AbortController();
    const p = s.poll("a", gone.signal);
    gone.abort();
    expect(await p).toBeNull();
    s.send("a", play(1));
    expect(await s.poll("a", gone.signal)).toBeNull();
    expect(await s.poll("a")).toEqual(play(1));
    const held = s.poll("a");
    s.clear();
    expect(await held).toBeNull();
    expect(s.connected("a")).toBe(false);
  });

  test("the body of a send", () => {
    expect(parseTvPlay({ videoId: "x", startS: null })).toEqual({ videoId: "x", startS: null });
    expect(parseTvPlay({ videoId: "x", startS: 0 })).toEqual({ videoId: "x", startS: 0 });
    for (const bad of [null, {}, { videoId: "x" }, { videoId: "x", startS: -1 }, { videoId: "x", startS: "4" }, { videoId: "x", startS: NaN }, { videoId: 3, startS: null }]) expect(parseTvPlay(bad)).toBeNull();
  });
});

describe("TV names", () => {
  test("from the model the shell sends", () => {
    expect(tvShortName("MRN85R85HAFXZA")).toBe("Samsung TV");
    expect(tvShortName("Mozilla/5.0 (SMART-TV; LINUX; Tizen 10.0) AppleWebKit/537.36")).toBe("Samsung TV");
    expect(tvShortName("Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36")).toBe("LG TV");
    expect(tvShortName("Google TV Sony BRAVIA")).toBe("Google TV");
    expect(tvShortName(null)).toBe("TV");
    expect(tvShortName("Mozilla/5.0 (Macintosh; Intel Mac OS X)")).toBe("TV");
  });

  test("the last IP number only when two would read the same", () => {
    const at = (ip: string, model: string | null) => ({ ip, model, server: "here" as const, serverName: "mac" });
    expect(nameTvs([at("10.0.0.5", "Google TV x"), at("10.0.0.6", null)]).map((t) => t.name)).toEqual(["Google TV", "TV"]);
    expect(nameTvs([at("10.0.0.5", null), at("10.0.0.6", null)]).map((t) => t.name)).toEqual(["TV 5", "TV 6"]);
  });
});

describe("the TV app", () => {
  test("a sent Video is pushed over another screen, and takes a Player's place with a new key", () => {
    const home = makeEntry({ kind: "home" });
    const route = (videoId: string) => ({ kind: "player" as const, videoId, startS: null, playingFrom: { source: "library" as const, ids: [] }, playlist: null });
    const pushed = openSent([home], route(V(1)));
    expect(pushed.map((e) => e.route.kind)).toEqual(["home", "player"]);
    const from: Entry = makeEntry(route(V(1)), "favorites");
    const replaced = openSent([home, from], route(V(1)));
    expect(replaced.length).toBe(2);
    expect(replaced[1]!.id).not.toBe(from.id);
    expect(replaced[1]!.fromPane).toBe("favorites");
  });

  test("the poll loop: plays what is sent, backs off on errors, waits long on an older server", async () => {
    const stop = new AbortController();
    const slept: number[] = [];
    const played: unknown[] = [];
    let clock = 0;
    const answers: (() => { play: ReturnType<typeof play> | null })[] = [
      () => ({ play: play(1) }),
      () => {
        throw new Error("down");
      },
      () => {
        throw new Error("down");
      },
      () => {
        throw new ApiError(404, "/api/tv/next");
      },
      () => {
        clock += 25_000; // held: asked again at once
        return { play: null };
      },
      () => ({ play: null }),
      () => {
        stop.abort();
        return { play: play(2) };
      },
    ];
    await pollSends({ next: async () => answers.shift()!(), play: (p) => played.push(p), signal: stop.signal, sleep: async (ms) => void slept.push(ms), now: () => clock });
    expect(played).toEqual([play(1)]);
    expect(slept).toEqual([1_000, 2_000, OLD_SERVER_MS, 2_000]);
  });
});

// ---- real servers ----

const base = mkdtempSync(join(tmpdir(), "tuva-send-"));
let mac: App;
let home: App;
let local = "";
let lan = "";
let homeLan = "";

/** A server with one Root and these Videos as `[n, youtubeId]`, its Library Server on, 127.0.0.1 approved as `kind`. */
async function server(name: string, videos: [number, string | null][], kind: "tv" | "mac") {
  const root = join(base, name, "root");
  mkdirSync(root, { recursive: true });
  const app = await startApp(loadConfig({ TUVA_DATA_DIR: join(base, name, "data"), TUVA_PORT: "0", TUVA_TV_PORT: "0", TUVA_TV_LOOPBACK: "1", TUVA_NO_OPEN: "1", TUVA_LOCAL_ROOT: root }));
  const rootId = (app.db.query("SELECT id FROM root").get() as { id: number }).id;
  for (const [n, youtubeId] of videos) {
    insertVideo(app.db, { id: n, title: `Video ${n}`, youtube_id: youtubeId });
    insertCopy(app.db, { video_id: n, root_id: rootId, rel_path: `v${n}.mp4`, size: 1, mtime: 1, playback: "native" });
  }
  expect(app.tv.start().ok).toBe(true);
  expect(app.tv.approve("127.0.0.1")).toBe(true);
  app.db.query("UPDATE approved_device SET kind = ?").run(kind);
  return app;
}

const localUrl = (app: App) => `http://127.0.0.1:${app.server.port}`;
const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const list = async () => ((await (await fetch(`${local}/api/send-to-tv`)).json()) as SendToTvDto).tvs;
/** A TV's poll, once the server holds it. */
async function holding(app: App, url: string) {
  const gone = new AbortController();
  const answer = fetch(`${url}/api/tv/next`, { signal: gone.signal }).then((r) => r.json() as Promise<{ play: unknown }>);
  answer.catch(() => {});
  for (let i = 0; i < 200 && !app.tv.connectedTvs().length; i++) await Bun.sleep(5);
  return { answer, gone };
}

beforeAll(async () => {
  mac = await server("mac", [[1, "yt1"], [2, "yt2"], [3, "yt3"]], "tv");
  // the Home Server: Video 1 under the same id, Video 2 under its own id with the same YouTube id, 4 only there
  home = await server("home", [[1, "yt1"], [22, "yt2"], [4, "yt4"]], "tv");
  local = localUrl(mac);
  lan = `http://127.0.0.1:${mac.tv.port}`;
  homeLan = `http://127.0.0.1:${home.tv.port}`;
});

afterAll(async () => {
  await mac?.stop();
  await home?.stop();
  rmSync(base, { recursive: true, force: true });
});

describe("the routes", () => {
  test("not connected until the TV app polls; approved and talking is not enough", async () => {
    await fetch(`${lan}/api/videos`);
    expect(await list()).toEqual([]);
    const r = await post(`${local}/api/send-to-tv`, { tv: "here:127.0.0.1", ...play(1) });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toContain("no longer connected");
  });

  test("a send reaches the held poll; the poll is not the TV talking", async () => {
    mac.tv.remove("127.0.0.1");
    mac.tv.approve("127.0.0.1");
    const { answer } = await holding(mac, lan);
    expect(mac.tv.state().playing).toBeNull();
    expect(mac.tv.approved()[0]!.lastSeenAt).toBeNull();
    const tvs = await list();
    expect(tvs.map((t) => [t.id, t.name, t.server])).toEqual([["here:127.0.0.1", "TV", "here"]]);
    const r = await post(`${local}/api/send-to-tv`, { tv: tvs[0]!.id, ...play(1, 30) });
    expect(await r.json()).toEqual({ ok: true, name: "TV" });
    expect(await answer).toEqual({ play: play(1, 30) });
  });

  test("404 unknown Video, 409 nothing here to play, 400 bad input", async () => {
    const { gone } = await holding(mac, lan);
    const send = async (body: unknown) => (await post(`${local}/api/send-to-tv`, body)).status;
    expect(await send({ tv: "here:127.0.0.1", ...play(99) })).toBe(404);
    mac.db.query("UPDATE copy SET missing_since = '2026-01-01' WHERE video_id = ?").run(V(3));
    const r = await post(`${local}/api/send-to-tv`, { tv: "here:127.0.0.1", ...play(3) });
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, expect.stringContaining("is not on")]);
    expect(await send({ tv: "here:127.0.0.1", videoId: V(1), startS: -2 })).toBe(400);
    expect(await send({ tv: "here:127.0.0.1", videoId: V(1) })).toBe(400);
    expect(await send({ ...play(1) })).toBe(400);
    expect(await send({ tv: "nowhere", ...play(1) })).toBe(409);
    gone.abort();
  });

  test("the Library Server never answers /api/send-to-tv, and a TV may not use the Macs' routes", async () => {
    expect((await fetch(`${lan}/api/send-to-tv`)).status).toBe(404);
    expect((await fetch(`${lan}/api/tvs`)).status).toBe(403);
    expect((await post(`${lan}/api/tvs/127.0.0.1/play`, play(1))).status).toBe(403);
    expect((await fetch(`${homeLan}/api/tv/next`, { method: "HEAD" })).status).toBe(200);
    home.db.query("UPDATE approved_device SET kind = 'mac'").run();
    expect((await fetch(`${homeLan}/api/tv/next`)).status).toBe(403);
    home.db.query("UPDATE approved_device SET kind = 'tv'").run();
  });

  test("turning the server off releases the held poll", async () => {
    const { answer } = await holding(mac, lan);
    mac.tv.stop();
    await answer.catch(() => null); // answered null, or cut with the listener
    expect(mac.tv.connectedTvs()).toEqual([]);
    mac.tv.start();
    lan = `http://127.0.0.1:${mac.tv.port}`;
  });

  test("a hang-up releases the poll on the server", async () => {
    const sends = new TvServer({ cfg: { tvPort: 0, passive: false, webDir: "", tvLoopback: true }, db: mac.db, sendTimes: { graceMs: 20 } });
    sends.setHandler(async () => new Response());
    expect(sends.start().ok).toBe(true);
    const { gone } = await holding({ tv: sends } as App, `http://127.0.0.1:${sends.port}`);
    expect(sends.connectedTvs().length).toBe(1);
    gone.abort();
    await Bun.sleep(80);
    expect(sends.connectedTvs()).toEqual([]);
    sends.stop();
  });

  test("a Home Server TV: listed, and the Video id is translated to its own", async () => {
    // The Home Server's TV holds its poll while its one Approved device is this Mac as a TV; then that address is a Mac
    const tv = await holding(home, homeLan);
    home.db.query("UPDATE approved_device SET kind = 'mac'").run();
    const theirs = home.tv.connectedTvs;
    home.tv.connectedTvs = () => [{ ip: "127.0.0.1", model: "Google TV x" }];
    const index = { "video_id": [V(1), V(22), V(4)], yt: ["yt1", "yt2", "yt4"] };
    index.video_id.forEach((id, i) => mac.db.query("INSERT INTO home_copy (id, video_id, youtube_id, size, available, playback) VALUES (?, ?, ?, 1, 1, 'native')").run(i + 1, id, index.yt[i]!));
    mac.db.query("INSERT INTO home_video (id, youtube_id, title, type, created_at, shared, chapters) VALUES (?, 'yt4', 'Four', 'other', '2026-01-01', 0, '[]')").run(V(4));
    const sender = new SendToTv({ db: mac.db, tv: mac.tv, target: () => homeLan });
    // a Video only the Home Server has is not unknown here, just not on this Mac
    const polled = await holding(mac, lan);
    expect(await sender.send("here:127.0.0.1", play(4))).toMatchObject({ ok: false, status: 409 });
    polled.gone.abort();
    mac.tv.remove("127.0.0.1");
    mac.tv.approve("127.0.0.1");

    const tvs = (await sender.list()).tvs;
    expect(tvs.map((t) => [t.id, t.name, t.server])).toEqual([["home:127.0.0.1", "Google TV", "home"]]);

    const sent: string[] = [];
    const realPlay = home.tv.play.bind(home.tv);
    home.tv.play = (_ip, p) => (sent.push(p.videoId), { ok: true });
    for (const n of [1, 2, 4]) expect(await sender.send("home:127.0.0.1", play(n))).toEqual({ ok: true, name: "Google TV" });
    expect(sent).toEqual([V(1), V(22), V(4)]);
    const none = await sender.send("home:127.0.0.1", play(3)); // the Home Server has no Copy of it
    expect(none).toMatchObject({ ok: false, status: 409 });

    home.tv.play = realPlay;
    home.tv.connectedTvs = theirs; // its own TV is a Mac now, so not connected: its 409 comes through
    expect(await sender.send("home:127.0.0.1", play(1))).toMatchObject({ ok: false, status: 409, error: "That TV is no longer connected" });
    tv.gone.abort();
  });

  test("an unreachable Home Server adds none, within about 2 s", async () => {
    const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    const sender = new SendToTv({ db: mac.db, tv: mac.tv, target: () => `http://127.0.0.1:${silent.port}` });
    const at = Date.now();
    expect((await sender.list()).tvs).toEqual([]);
    expect(Date.now() - at).toBeLessThan(3_000);
    expect(await sender.send("home:127.0.0.1", play(1))).toMatchObject({ ok: false, status: 409 });
    silent.stop(true);
  }, 15_000);
});
