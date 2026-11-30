// Home Server Copies through the Playback session (#270, src/shared/playback/session.ts): the Home Server dropping
// mid-play, the hold on "Home Server unreachable", Retry, the 30 s health check, and resuming at the same place. These
// pin what `homeDropped`, `holdHomeDown`, `retryHome` and the health check in the web Player did (home-server-spec 9).
// Fake element, in-memory server, manual clock (test/helpers/playback.ts); web's real CopyRules.
import { describe, expect, test } from "bun:test";
import { TV_SETTINGS, WEB_SETTINGS, plainCopyRules, type PlaybackSettings } from "../src/shared/playback/ports";
import { PlaybackSession } from "../src/shared/playback/session";
import type { VideoDto } from "../src/shared/types";
import { webCopyRules } from "../src/web/playbackCopies";
import { FakeLive, FakeVideo, ManualClock, MemoryServer, copyOf, flush, videoOf } from "./helpers/playback";

const NETWORK = 2;
const HEALTH_MS = 30_000;

const home = (id: number) => copyOf(id, { rootKind: "external", homeId: -id, url: `/home/copies/${-id}/file` });
/** Only the Home Server has this Video. */
const homeOnly = () => videoOf([], { homeCopies: [home(-10)] });
/** This Mac has Copy 1 (usable); the Home Server's -10 ranks below it, so it plays only when picked. */
const both = () => videoOf([copyOf(1)], { homeCopies: [home(-10)] });

function rig(settings: PlaybackSettings = WEB_SETTINGS) {
  const el = new FakeVideo();
  const server = settings === WEB_SETTINGS ? MemoryServer.web() : new MemoryServer();
  const clock = new ManualClock();
  const live = new FakeLive();
  const said: string[] = [];
  let emptied = 0;
  const web = settings === WEB_SETTINGS;
  const session = new PlaybackSession({ element: el, server, clock, settings, copies: web ? webCopyRules : plainCopyRules, live, say: (t) => said.push(t) });
  session.resume = { videoId: "v1", duration: () => 600, fallbackPosition: () => 3 };
  // the Player's part: the Copy's file under the load token
  session.hooks = {
    load: (l) => {
      if (!l.live) session.attach({ copyId: l.copyId, at: l.at, play: l.play, announce: l.announce, src: l.src }, l.token);
    },
    emptied: () => void emptied++,
  };
  return { el, server, clock, live, session, said, emptied: () => emptied };
}
type Rig = ReturnType<typeof rig>;

/** Play Copy `id` of `video` from `at`, its metadata in, the element at `pos`. */
async function playing(r: Rig, video: VideoDto, id: number, pos = 77, play = true) {
  r.server.videoAnswer = video;
  r.session.open(video, () => ({ at: 42 }), play);
  await flush();
  if (r.session.state.copyId !== id) {
    r.session.pickCopy(id);
    await flush();
  }
  r.el.metadata(600);
  await flush();
  r.el.paused = !play;
  r.el.currentTime = pos;
}

const loads = (el: FakeVideo) => el.calls.filter((c) => c.startsWith("load"));

describe("a Home Server Copy plays", () => {
  test("it is loaded through the server's routing (negative id), and the Preferred Copy when only the Home Server has the Video", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10);
    expect(r.session.state).toMatchObject({ phase: "ready", copyId: -10 });
    expect(r.el.src).toBe("/f/-10");
  });
});

describe("the Home Server drops mid-play", () => {
  test("unreachable, no usable Copy on this Mac: held on homedown, place kept, element emptied, no failover", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    r.el.fail(NETWORK);
    await flush();
    expect(r.session.state).toMatchObject({ phase: "homedown", hold: 77, copyId: -10, homeName: "Mac mini" });
    expect(r.el.src).toBe(""); // emptied
    expect(r.el.calls.slice(-3)).toEqual(["pause", "empty", "load "]);
    expect(r.emptied()).toBe(1);
    expect(r.session.started).toBe(false); // stop(): nothing more is written
    expect(r.server.fileAsks).toEqual([]); // the retry policy was not consulted
    expect(r.session.failed.has(-10)).toBe(false); // the Copy is not marked failed
    expect(loads(r.el).length).toBe(2); // the load of -10, then the emptying
  });

  test("the hold writes Resume first (the Home Server's id is not named, web)", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.homeReach = { connected: false, server: null };
    r.el.fail(NETWORK);
    await flush();
    expect(r.server.resumes.at(-1)).toMatchObject({ videoId: "v1", resumeS: 77, copyId: null });
  });

  test("it keeps whether it was playing: a paused play is held paused", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77, false);
    r.server.homeReach = { connected: false, server: null };
    r.el.fail(NETWORK);
    await flush();
    r.server.homeReach = { connected: true, server: "Mac mini" };
    await r.session.retryHome();
    await flush();
    r.el.metadata();
    expect(r.session.state.phase).toBe("ready");
    expect(r.el.calls).not.toContain("play"); // held paused, loaded paused
  });

  test("unreachable, but a usable Copy on this Mac: it takes over at the same place and play state", async () => {
    const r = rig();
    await playing(r, both(), -10, 88);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    r.el.fail(NETWORK);
    await flush();
    expect(r.session.state).toMatchObject({ phase: "loading", copyId: 1 });
    expect(r.el.src).toBe("/f/1");
    r.el.metadata(600);
    expect(r.el.currentTime).toBe(88);
    expect(r.el.paused).toBe(false);
    expect(r.said.at(-1)).toContain("Switching to local Copy");
  });

  test("the Home Server answers: the Copy itself is broken, so the usual retry policy goes on", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.setFileStatus(-10, 404);
    r.el.fail(NETWORK);
    await flush();
    expect(r.session.state.phase).not.toBe("homedown");
    expect(r.server.homeAsks).toBe(1);
    expect(r.server.fileAsks).toEqual([-10]);
  });

  test("this machine's own server does not answer either: counts as unreachable", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.homeReach = "throw";
    r.el.fail(NETWORK);
    await flush();
    expect(r.session.state.phase).toBe("homedown");
    expect(r.session.state.homeName).toBeNull();
  });

  test("an outage of this machine's server on a Home Server Copy: the hold wins over the outage backoff (#281)", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.down = true;
    r.server.homeReach = "throw";
    r.el.crash(NETWORK);
    await flush();
    expect(r.session.state).toMatchObject({ phase: "homedown", reconnecting: false, hold: 77, copyId: -10 });
    expect(r.server.fileAsks).toEqual([]); // the retry policy is not asked
    await r.clock.advance(60_000);
    expect(loads(r.el)).toEqual(["load /f/-10", "load "]); // emptied, never loaded again by a retry
  });

  test("a Home Server drop as Chrome gives it (paused first): this Mac's Copy takes over playing (#281)", async () => {
    const r = rig();
    await playing(r, both(), -10, 88);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    r.el.crash(NETWORK);
    await flush();
    r.el.metadata(600);
    expect(r.el.paused).toBe(false);
  });

  test("a Copy switch while the Home Server is being asked: the answer is dropped", async () => {
    const r = rig();
    await playing(r, both(), -10, 77);
    r.server.hold = true;
    r.server.homeReach = { connected: false, server: "Mac mini" };
    r.el.fail(NETWORK);
    await flush();
    r.session.pickCopy(1);
    r.server.release();
    await flush();
    expect(r.session.state).toMatchObject({ phase: "loading", copyId: 1 });
    expect(r.el.src).toBe("/f/1");
  });

  test("a Live stream of a Home Server Copy failing is held the same way, its quality kept", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    await r.session.pickQuality("720");
    await flush();
    r.el.metadata(600);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    r.live.fatal!();
    await flush();
    expect(r.session.state).toMatchObject({ phase: "homedown", quality: "720" });
  });

  test("a local Copy's error never asks the Home Server", async () => {
    const r = rig();
    await playing(r, both(), 1, 77);
    r.server.setFileStatus(1, 200);
    r.el.fail(NETWORK);
    await flush();
    expect(r.server.homeAsks).toBe(0);
  });

  test("TV never sees one: a negative id is an ordinary Copy, the Home Server is not asked", async () => {
    const r = rig(TV_SETTINGS);
    const v = videoOf([copyOf(-10)]);
    await playing(r, v, -10, 77);
    r.el.fail(NETWORK);
    await flush();
    expect(r.server.homeAsks).toBe(0);
    expect(r.server.videoAsks.length).toBeGreaterThan(0); // TV's own probe
  });
});

describe("Retry on Home Server unreachable", () => {
  async function held(r: Rig, pos = 77, play = true) {
    await playing(r, homeOnly(), -10, pos, play);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    r.el.fail(NETWORK);
    await flush();
    expect(r.session.state.phase).toBe("homedown");
  }

  test("still away: said, the overlay stays, Retry is free again", async () => {
    const r = rig();
    await held(r);
    await r.session.retryHome();
    expect(r.said.at(-1)).toBe("Home Server unreachable");
    expect(r.session.state).toMatchObject({ phase: "homedown", retrying: false, hold: 77 });
    expect(loads(r.el).length).toBe(2);
  });

  test("it shows Trying… while it asks, and a second press meanwhile does nothing", async () => {
    const r = rig();
    await held(r);
    r.server.hold = true;
    const asked = r.server.homeAsks;
    const first = r.session.retryHome();
    await flush();
    expect(r.session.state.retrying).toBe(true);
    await r.session.retryHome();
    expect(r.server.homeAsks).toBe(asked + 1);
    r.server.release();
    await first;
    expect(r.session.state.retrying).toBe(false);
  });

  test("it answers: the same Copy loads at the kept place and plays on", async () => {
    const r = rig();
    await held(r, 77);
    r.server.homeReach = { connected: true, server: "Mac mini" };
    await r.session.retryHome();
    await flush();
    expect(r.session.state).toMatchObject({ phase: "loading", copyId: -10 });
    expect(r.el.src).toBe("/f/-10");
    r.el.metadata(600);
    await flush();
    expect(r.el.currentTime).toBe(77);
    expect(r.el.paused).toBe(false);
    expect(r.session.state.phase).toBe("ready");
    expect(r.said.some((t) => t.includes("unreachable"))).toBe(false);
  });

  test("a held pause stays a pause after Retry", async () => {
    const r = rig();
    await held(r, 61, false);
    r.server.homeReach = { connected: true, server: "Mac mini" };
    await r.session.retryHome();
    await flush();
    r.el.metadata(600);
    await flush();
    expect(r.el.currentTime).toBe(61);
    expect(r.el.calls.filter((c) => c === "play").length).toBe(0);
  });

  test("an answer that comes after the Copy changed does nothing", async () => {
    const r = rig();
    await held(r);
    r.server.homeReach = { connected: true, server: "Mac mini" };
    r.server.hold = true;
    const p = r.session.retryHome();
    await flush();
    r.session.show("ready"); // the phase moved on meanwhile
    r.server.release();
    await p;
    expect(r.session.state.phase).toBe("ready");
    expect(r.el.src).toBe("");
  });

  test("TV never asks: Retry does nothing there", async () => {
    const r = rig(TV_SETTINGS);
    await r.session.retryHome();
    expect(r.server.homeAsks).toBe(0);
  });
});

describe("the 30 s health check", () => {
  test("while a Home Server Copy plays: asked every 30 s, quiet while it answers", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    expect(r.server.homeAsks).toBe(0);
    await r.clock.advance(HEALTH_MS - 1);
    expect(r.server.homeAsks).toBe(0);
    await r.clock.advance(1);
    expect(r.server.homeAsks).toBe(1);
    await r.clock.advance(HEALTH_MS);
    expect(r.server.homeAsks).toBe(2);
    expect(r.session.state.phase).toBe("ready");
    expect(r.session.state.homeName).toBe("Mac mini");
  });

  test("the Home Server goes away: held at the playing position, and the check stops", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    r.el.currentTime = 91;
    await r.clock.advance(HEALTH_MS);
    expect(r.session.state).toMatchObject({ phase: "homedown", hold: 91 });
    expect(r.el.src).toBe("");
    const asks = r.server.homeAsks;
    await r.clock.advance(HEALTH_MS * 3);
    expect(r.server.homeAsks).toBe(asks);
  });

  test("a usable Copy on this Mac takes over from the check", async () => {
    const r = rig();
    await playing(r, both(), -10, 55);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    await r.clock.advance(HEALTH_MS);
    expect(r.session.state).toMatchObject({ phase: "loading", copyId: 1 });
    r.el.metadata(600);
    expect(r.el.currentTime).toBe(55);
  });

  test("this machine's own server not answering is ignored by the check", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.homeReach = "throw";
    await r.clock.advance(HEALTH_MS * 2);
    expect(r.session.state.phase).toBe("ready");
    expect(r.server.homeAsks).toBe(2);
  });

  test("after Retry brings the Copy back, the check runs again", async () => {
    const r = rig();
    await playing(r, homeOnly(), -10, 77);
    r.server.homeReach = { connected: false, server: "Mac mini" };
    await r.clock.advance(HEALTH_MS);
    expect(r.session.state.phase).toBe("homedown");
    r.server.homeReach = { connected: true, server: "Mac mini" };
    await r.session.retryHome();
    await flush();
    r.el.metadata(600);
    await flush();
    const asks = r.server.homeAsks;
    await r.clock.advance(HEALTH_MS);
    expect(r.server.homeAsks).toBe(asks + 1);
  });

  test("a local Copy is not checked, and neither is a play on TV", async () => {
    const a = rig();
    await playing(a, both(), 1, 77);
    await a.clock.advance(HEALTH_MS * 3);
    expect(a.server.homeAsks).toBe(0);
    const t = rig(TV_SETTINGS);
    await playing(t, videoOf([copyOf(-10)]), -10, 77);
    await t.clock.advance(HEALTH_MS * 3);
    expect(t.server.homeAsks).toBe(0);
  });

  test("switching to a local Copy stops the check; leaving the Player stops it too", async () => {
    const r = rig();
    await playing(r, both(), -10, 77);
    r.session.pickCopy(1);
    await flush();
    await r.clock.advance(HEALTH_MS * 2);
    expect(r.server.homeAsks).toBe(0);
    const q = rig();
    await playing(q, homeOnly(), -10, 77);
    q.session.close();
    await q.clock.advance(HEALTH_MS * 2);
    expect(q.server.homeAsks).toBe(0);
  });
});
