// Retry and Copy failover through the Playback session (#268, src/shared/playback/session.ts): opening a Video, a
// media error retried or given up as each side's retry settings say, failover to the next Preferred Copy at the same
// place, the library moving under the play, and stale answers dropped. Fake element, in-memory server, manual clock
// (test/helpers/playback.ts); each side's real CopyRules.
import { describe, expect, test } from "bun:test";
import { TV_SETTINGS, WEB_SETTINGS, type PlaybackSettings } from "../src/shared/playback/ports";
import { PlaybackSession, type PlaybackState } from "../src/shared/playback/session";
import type { CopyDto, VideoDto } from "../src/shared/types";
import { tvCopyRules } from "../src/tv/playbackCopies";
import { webCopyRules } from "../src/web/playbackCopies";
import { FakeVideo, ManualClock, MemoryServer, copyOf, flush, videoOf } from "./helpers/playback";

const NETWORK = 2;
const DECODE = 3;

function rig(settings: PlaybackSettings = TV_SETTINGS) {
  const el = new FakeVideo();
  const server = settings === WEB_SETTINGS ? MemoryServer.web() : new MemoryServer();
  const clock = new ManualClock();
  const said: string[] = [];
  let emptied = 0;
  const session = new PlaybackSession({ element: el, server, clock, settings, copies: settings === TV_SETTINGS ? tvCopyRules : webCopyRules, say: (t) => said.push(t) });
  session.resume = { videoId: "v1", duration: () => 600, fallbackPosition: () => 0 };
  // the Player's part: give the element the Copy's file under the load token
  session.hooks = {
    load: (l) => void session.attach({ copyId: l.copyId, at: l.at, play: l.play, announce: l.announce, src: `/f/${l.copyId}` }, l.token),
    emptied: () => void emptied++,
  };
  const seen: PlaybackState[] = [];
  session.subscribe((s) => seen.push(s));
  return { el, server, clock, session, said, seen, emptied: () => emptied };
}

type Rig = ReturnType<typeof rig>;

/** Open `video` at `at` and let its metadata in: Copy playing (or paused) at `at`. */
async function playing(r: Rig, video: VideoDto, at = 42, play = true) {
  r.server.videoAnswer = video;
  r.session.open(video, () => ({ at }), play);
  await flush();
  r.el.metadata(600);
  await flush();
  r.el.paused = !play;
}

const loads = (el: FakeVideo) => el.calls.filter((c) => c.startsWith("load"));

describe("opening a Video", () => {
  test("the Preferred Copy plays from the start asked for; announce is passed on", async () => {
    const r = rig();
    const v = videoOf([copyOf(1, { tv: { decision: null, order: "live" } }), copyOf(2)]);
    r.session.open(v, (c) => ({ at: c ? 12 : 0, announce: true }));
    await flush();
    expect(r.el.src).toBe("/f/2"); // TV: a Copy it plays as-is before one it plays as a Live stream
    expect(r.session.pending).toEqual({ at: 12, play: true, announce: true });
    r.el.metadata();
    expect(r.el.currentTime).toBe(12);
    expect(r.session.state.phase).toBe("ready");
  });

  test("no Copy to play: Copy unavailable, its place kept", async () => {
    const r = rig(WEB_SETTINGS);
    r.session.open(videoOf([copyOf(1, { available: false })]), (c) => ({ at: c ? 1 : 33 }));
    await flush();
    expect(r.session.state).toMatchObject({ phase: "unavailable", hold: 33 });
    expect(r.el.calls).toEqual([]);
  });
});

// One retry policy on both Players (#281): the TV's outage backoff, network retries and decode retry, the same counter
// lifetimes; web asks for the file where the TV refreshes the Video.
const SIDES = [
  ["TV", TV_SETTINGS],
  ["web", WEB_SETTINGS],
] as const;

for (const [side, settings] of SIDES) {
  describe(`${side}: retry (one policy, #281)`, () => {
    test("a decode error is retried once, 1.5 s later, then the Copy is failed with the codecs message", async () => {
      const r = rig(settings);
      const v = videoOf([copyOf(1)]);
      await playing(r, v);
      r.el.currentTime = 42;
      r.el.fail(DECODE);
      await flush();
      if (side === "TV") expect(r.server.videoAsks).toEqual(["v1"]); // the server is asked why
      else expect(r.server.fileAsks).toEqual([1]);
      expect(r.session.state.reconnecting).toBe(false); // not a network retry
      await r.clock.advance(1499);
      expect(loads(r.el)).toEqual(["load /f/1"]);
      await r.clock.advance(1);
      expect(loads(r.el)).toEqual(["load /f/1", "load /f/1"]);
      expect(r.session.pending).toEqual({ at: 42, play: true, announce: false });
      r.el.fail(DECODE); // again, before its metadata
      await flush();
      expect(r.session.state).toMatchObject({ phase: "failed", hold: 42, failedCopy: { id: 1 } });
      expect(r.el.calls.slice(-3)).toEqual(["pause", "empty", "load "]);
      expect(r.emptied()).toBe(1);
      expect(r.session.state.copyId).toBe(side === "TV" ? null : 1); // TV lets go of it (releaseCopyOnStop)
      await r.clock.advance(60_000);
      expect(loads(r.el).length).toBe(3); // nothing more
    });

    test("the decode retry is spent per Copy: a later decode error on it fails at once, even after its metadata", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1)]));
      r.el.fail(DECODE);
      await r.clock.advance(1500);
      r.el.metadata();
      r.el.fail(DECODE);
      await flush();
      expect(r.session.state.phase).toBe("failed");
    });

    test("a network error while the server answers is retried with backoff, then the Copy is unavailable (not failed)", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1)]));
      for (const ms of [1500, 3000, 5000, 8000]) {
        r.el.fail(NETWORK);
        await flush();
        expect(r.session.state.reconnecting).toBe(true);
        const n = loads(r.el).length;
        await r.clock.advance(ms - 1);
        expect(loads(r.el).length).toBe(n);
        await r.clock.advance(1);
        expect(loads(r.el).length).toBe(n + 1);
      }
      r.el.fail(NETWORK);
      await flush();
      expect(r.session.state).toMatchObject({ phase: "unavailable", reconnecting: false, failedCopy: null });
      expect(r.session.failed.has(1)).toBe(false); // it plays again when the library says it is back
    });

    test("the budget starts over once a load reaches its metadata", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1)]));
      for (let i = 0; i < 4; i++) {
        r.el.fail(NETWORK);
        await r.clock.advance(15_000);
        r.el.metadata();
      }
      r.el.fail(NETWORK);
      await flush();
      expect(r.session.state.phase).toBe("ready"); // a 5th error is a first one again
      await r.clock.advance(1500);
      expect(r.session.state.phase).toBe("loading");
    });

    test("an outage backs off (1.5, 3, 5 s…) for as long as it takes, reconnecting, then plays on at the same place", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1)]));
      r.el.currentTime = 42;
      r.server.down = true;
      for (const ms of [1500, 3000, 5000, 8000, 12000, 15000, 15000]) {
        r.el.fail(NETWORK);
        await flush();
        expect(r.session.state.reconnecting).toBe(true);
        await r.clock.advance(ms - 1);
        const n = loads(r.el).length;
        await r.clock.advance(1);
        expect(loads(r.el).length).toBe(n + 1);
        expect(r.session.state).toMatchObject({ phase: "loading", reconnecting: true, copyId: 1 });
      }
      r.server.down = false; // the Mac woke up: the reload gets its metadata
      r.el.metadata();
      await flush();
      expect(r.el.currentTime).toBe(42);
      expect(r.el.calls.at(-1)).toBe("play");
      expect(r.session.state).toMatchObject({ phase: "ready", reconnecting: false });
    });

    test("an outage does not spend the network budget: a stream error once the server is back still gets its retries", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1)]));
      r.server.down = true;
      for (let i = 0; i < 6; i++) {
        r.el.fail(NETWORK);
        await r.clock.advance(15_000);
      }
      r.server.down = false;
      r.el.fail(NETWORK);
      await flush();
      expect(r.session.state).toMatchObject({ phase: "loading", reconnecting: true });
    });
  });

  describe(`${side}: the play state survives the error (Chrome marks the element paused first, #281)`, () => {
    test("a failover keeps playing", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1), copyOf(2)]));
      r.el.currentTime = 42;
      r.server.videoAnswer = videoOf([copyOf(1, { missing: true }), copyOf(2)]);
      r.server.setFileStatus(1, 404);
      r.el.crash(NETWORK);
      await flush();
      expect(r.el.src).toBe("/f/2");
      expect(r.session.pending).toEqual({ at: 42, play: true, announce: false });
      r.el.metadata();
      await flush();
      expect(r.el.calls.at(-1)).toBe("play");
      expect(r.el.paused).toBe(false);
    });

    test("a failover keeps playing when the engine fires a pause after the error (as seen in the smoke run)", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1), copyOf(2)]));
      r.server.setFileStatus(1, 404);
      r.el.failThenPause(NETWORK);
      await flush();
      expect(r.el.src).toBe("/f/2");
      expect(r.session.pending).toMatchObject({ play: true });
    });

    test("a file deleted under the play fails over though the library has not noticed yet (the file is asked on both sides)", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1), copyOf(2)])); // the Video still says Copy 1 is Available
      r.server.setFileStatus(1, 404);
      r.el.failThenPause(NETWORK);
      await flush();
      expect(r.server.fileAsks).toEqual([1]);
      expect(r.el.src).toBe("/f/2");
      expect(r.session.failed.has(1)).toBe(false); // lost, not failed: it plays again once the file is back
    });

    test("a recovered outage keeps playing", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1)]));
      r.server.down = true;
      r.el.crash(NETWORK);
      await r.clock.advance(1500);
      r.el.crash(NETWORK); // the reload fails too, before its metadata
      await r.clock.advance(3000);
      r.server.down = false;
      r.el.metadata();
      await flush();
      expect(r.el.calls.at(-1)).toBe("play");
      expect(r.el.paused).toBe(false);
    });

    test("a play the user paused stays paused across the error", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1), copyOf(2)]), 42, false);
      r.server.videoAnswer = videoOf([copyOf(1, { missing: true }), copyOf(2)]);
      r.server.setFileStatus(1, 404);
      r.el.crash(NETWORK);
      await flush();
      expect(r.session.pending).toMatchObject({ play: false });
      r.el.metadata();
      expect(r.el.calls).not.toContain("play");
    });

    test("picking a Copy while a retry waits plays it, as the play was", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1), copyOf(2)]));
      r.el.crash(NETWORK);
      await flush();
      r.session.pickCopy(2);
      await flush();
      expect(r.session.pending).toMatchObject({ play: true });
    });

    test("a refused play counts as paused at the next error", async () => {
      const r = rig(settings);
      await playing(r, videoOf([copyOf(1), copyOf(2)]));
      r.el.fail(DECODE);
      r.el.refusePlay = true;
      await r.clock.advance(1500);
      r.el.metadata(); // the retry's play() is refused
      await flush();
      r.server.videoAnswer = videoOf([copyOf(1, { missing: true }), copyOf(2)]);
      r.server.setFileStatus(1, 404);
      r.el.crash(NETWORK);
      await flush();
      expect(r.session.pending).toMatchObject({ play: false });
    });
  });
}

describe("TV: the Video refreshed after an error", () => {
  test("a refreshed Video is handed to the Player", async () => {
    const r = rig();
    await playing(r, videoOf([copyOf(1)]));
    const fresh = videoOf([copyOf(1), copyOf(2)]);
    r.server.videoAnswer = fresh;
    let got: VideoDto | null = null;
    r.session.hooks.refreshed = (v) => (got = v);
    r.el.fail(DECODE);
    await flush();
    expect(got!).toBe(fresh);
    expect(r.session.video).toBe(fresh);
  });
});

describe("Copy failover", () => {
  test("a lost Copy moves to the next Preferred Copy at the same position, playing", async () => {
    const r = rig();
    const v = videoOf([copyOf(1), copyOf(2)]);
    await playing(r, v);
    r.el.currentTime = 42;
    r.server.videoAnswer = videoOf([copyOf(1, { missing: true }), copyOf(2)]); // the Root unmounted
    r.el.fail(NETWORK);
    await flush();
    expect(r.said).toEqual(["Switching to local Copy · mp4 · 1080p"]);
    expect(r.server.resumes.at(-1)).toMatchObject({ resumeS: 42, copyId: 1 }); // written before the switch
    expect(r.el.src).toBe("/f/2");
    expect(r.session.state).toMatchObject({ phase: "loading", copyId: 2, shownId: 2 });
    r.el.metadata();
    await flush();
    expect(r.el.currentTime).toBe(42);
    expect(r.el.calls.at(-1)).toBe("play");
  });

  test("a paused play stays paused on the next Copy", async () => {
    const r = rig(WEB_SETTINGS);
    await playing(r, videoOf([copyOf(1), copyOf(2)]), 42, false);
    r.el.currentTime = 50;
    r.server.setFileStatus(1, 404);
    r.el.fail(NETWORK);
    await flush();
    expect(r.said[0]).toBe("Switching to local Copy · mp4 · 1080p"); // the web's wording
    expect(r.session.pending).toEqual({ at: 50, play: false, announce: false });
    r.el.metadata();
    expect(r.el.currentTime).toBe(50);
    expect(r.el.calls).not.toContain("play");
  });

  test("a failed Copy is skipped from then on; picking it gives it another chance, at the same place", async () => {
    const r = rig();
    await playing(r, videoOf([copyOf(1), copyOf(2)]));
    r.el.fail(DECODE);
    await r.clock.advance(1500);
    r.el.fail(DECODE);
    await flush();
    expect(r.session.failed.has(1)).toBe(true);
    expect(r.el.src).toBe("/f/2");
    r.el.metadata();
    r.el.currentTime = 70;
    r.session.pickCopy(1);
    expect(r.session.failed.has(1)).toBe(false);
    expect(r.said.at(-1)).toBe("Copy: mp4 · 1080p");
    await flush();
    expect(r.el.src).toBe("/f/1");
    expect(r.session.pending).toMatchObject({ at: 70, play: true });
  });

  for (const [side, settings] of SIDES) {
    test(`${side}: the library moves: a Copy back after unavailable plays from the kept place`, async () => {
      const t = rig(settings);
      await playing(t, videoOf([copyOf(1)]));
      t.el.currentTime = 42;
      t.session.copiesChanged(videoOf([copyOf(1, { available: false })]));
      expect(t.session.state).toMatchObject({ phase: "unavailable", hold: 42 });
      t.session.copiesChanged(videoOf([copyOf(1)]), false);
      await flush();
      expect(t.said.at(-1)).toBe("Copy available again · mp4 · 1080p");
      expect(t.session.pending).toMatchObject({ at: 42, play: false });
    });

    test(`${side}: a Copy that disappears while it loads fails over at once (#281: the TV used to wait for ready)`, async () => {
      const t = rig(settings);
      t.session.open(videoOf([copyOf(1), copyOf(2)]), () => ({ at: 5 }));
      await flush();
      expect(t.session.state.phase).toBe("loading");
      t.session.copiesChanged(videoOf([copyOf(1, { missing: true }), copyOf(2)]));
      await flush();
      expect(t.el.src).toBe("/f/2");
      expect(t.session.pending).toMatchObject({ at: 5, play: true });
    });

    test(`${side}: a Copy switch is said the same way, 3 s each (#281)`, async () => {
      const el = new FakeVideo();
      const server = new MemoryServer();
      const said: [string, number | undefined][] = [];
      const session = new PlaybackSession({ element: el, server, clock: new ManualClock(), settings, copies: side === "TV" ? tvCopyRules : webCopyRules, say: (t, ms) => said.push([t, ms]) });
      session.hooks = { load: (l) => void session.attach({ copyId: l.copyId, at: l.at, play: l.play, src: `/f/${l.copyId}` }, l.token) };
      const ext = (o = {}) => copyOf(2, { rootKind: "external", height: 720, ...o });
      const gone = { available: false, missing: true };
      const v = videoOf([copyOf(1), ext()]);
      server.videoAnswer = v;
      session.open(v, () => ({ at: 0 }));
      await flush();
      el.metadata();
      session.pickCopy(2);
      session.copiesChanged(videoOf([copyOf(1), ext(gone)]));
      await flush();
      session.copiesChanged(videoOf([copyOf(1, gone), ext(gone)]));
      session.copiesChanged(videoOf([copyOf(1), ext(gone)]));
      expect(said).toEqual([
        ["Copy: mp4 · 720p", 3000],
        ["Switching to local Copy · mp4 · 1080p", 3000],
        ["Copy available again · mp4 · 1080p", 3000],
      ]);
    });
  }
});

describe("stale answers are ignored (the load token)", () => {
  test("a retry waiting while the user picks another Copy loads nothing", async () => {
    const r = rig();
    await playing(r, videoOf([copyOf(1), copyOf(2)]));
    r.el.fail(NETWORK);
    await flush();
    r.session.pickCopy(2);
    await flush();
    await r.clock.advance(20_000);
    expect(loads(r.el)).toEqual(["load /f/1", "load /f/2"]);
  });

  test("the server's answer after a newer load does nothing", async () => {
    const r = rig();
    await playing(r, videoOf([copyOf(1), copyOf(2)]));
    r.server.hold = true;
    r.server.videoAnswer = videoOf([copyOf(1, { missing: true }), copyOf(2)]);
    r.el.fail(NETWORK);
    await flush();
    r.session.pickCopy(1); // the same Copy again: a newer load
    await flush();
    r.server.release();
    await r.clock.advance(20_000);
    expect(loads(r.el)).toEqual(["load /f/1", "load /f/1"]);
    expect(r.said).not.toContain("Switching to local Copy · mp4 · 1080p");
  });

  test("an error on an emptied element, or after close, is not asked about", async () => {
    const r = rig();
    await playing(r, videoOf([copyOf(1)]));
    r.session.close();
    r.el.fail(NETWORK);
    await flush();
    expect(r.server.videoAsks).toEqual([]);
    const s = rig();
    s.el.fail(NETWORK); // nothing loaded
    await flush();
    expect(s.server.videoAsks).toEqual([]);
  });
});

describe("web: the 503 path (the file asked for, prepareFallbacks)", () => {
  const native = (id: number): CopyDto => copyOf(id);

  test("a 503 with the Fallback made: two more tries 1.5 s apart, then the Copy is lost as failed", async () => {
    const r = rig(WEB_SETTINGS);
    await playing(r, videoOf([copyOf(1), copyOf(2)]));
    r.el.currentTime = 42;
    r.server.setFileStatus(1, 503);
    r.server.infos.set(1, native(1));
    for (let i = 0; i < 2; i++) {
      r.el.fail(NETWORK);
      await flush();
      expect(r.session.state.reconnecting).toBe(false); // the web shows no "reconnecting"
      await r.clock.advance(1499);
      const n = loads(r.el).length;
      await r.clock.advance(1);
      expect(loads(r.el)).toHaveLength(n + 1);
      expect(r.el.src).toBe("/f/1");
    }
    r.el.fail(NETWORK);
    await flush();
    expect(r.session.failed.has(1)).toBe(true);
    expect(r.el.src).toBe("/f/2");
    expect(r.session.pending).toMatchObject({ at: 42, play: true });
  });

  test("the 503 tries start over once a load reaches its metadata, like the TV's counters (#281: were for the Player's life)", async () => {
    const r = rig(WEB_SETTINGS);
    await playing(r, videoOf([copyOf(1)]));
    r.server.setFileStatus(1, 503);
    r.server.infos.set(1, native(1));
    for (let i = 0; i < 2; i++) {
      r.el.fail(NETWORK);
      await r.clock.advance(1500);
      r.el.metadata();
    }
    r.el.fail(NETWORK);
    await flush();
    expect(r.session.state.phase).toBe("ready"); // a first hiccup again: retried
    await r.clock.advance(1500);
    expect(r.session.state.phase).toBe("loading");
    r.el.fail(NETWORK);
    await r.clock.advance(1500);
    r.el.fail(NETWORK); // the third in a row, no metadata between
    await flush();
    expect(r.session.state).toMatchObject({ phase: "failed", copyId: 1 }); // web keeps the Copy id
  });

  test("a 503 with the Fallback not made: prepare it (preparing, with progress), then play on at the same place", async () => {
    const r = rig(WEB_SETTINGS);
    await playing(r, videoOf([copyOf(1)]));
    r.el.currentTime = 42;
    r.server.setFileStatus(1, 503);
    r.server.infos.set(1, copyOf(1, { playback: "remux", fallback: { state: "running", progress: 0.2 } }));
    r.el.fail(NETWORK);
    await flush();
    expect(r.server.prepareAsks).toEqual([1]);
    expect(r.session.state).toMatchObject({ phase: "preparing", preparing: 0.5 });
    await r.clock.advance(700);
    expect(r.el.src).toBe("/f/1");
    expect(loads(r.el)).toHaveLength(2);
    r.el.metadata();
    expect(r.el.currentTime).toBe(42);
    expect(r.session.state).toMatchObject({ phase: "ready" });
  });

  test("a Fallback that cannot be made loses the Copy as failed", async () => {
    const r = rig(WEB_SETTINGS);
    await playing(r, videoOf([copyOf(1)]));
    r.server.setFileStatus(1, 503);
    r.server.infos.set(1, copyOf(1, { playback: "transcode", fallback: { state: "failed" } }));
    r.server.prepareResults = ["failed"];
    r.el.fail(NETWORK);
    await r.clock.advance(700);
    expect(r.session.state).toMatchObject({ phase: "failed", hold: 42 });
  });

  test("the file gone (404): Copy unavailable, not failed; served (200): the element's error decides; no answer: retrying (#281)", async () => {
    const gone = rig(WEB_SETTINGS);
    await playing(gone, videoOf([copyOf(1)]));
    gone.server.setFileStatus(1, 404);
    gone.el.fail(DECODE);
    await flush();
    expect(gone.session.state.phase).toBe("unavailable");

    const served = rig(WEB_SETTINGS);
    await playing(served, videoOf([copyOf(1)]));
    served.el.fail(DECODE);
    await flush();
    expect(served.session.state.phase).toBe("ready"); // the one decode retry waits
    served.el.fail(NETWORK);
    await flush();
    expect(served.session.state.reconnecting).toBe(true);

    const none = rig(WEB_SETTINGS);
    await playing(none, videoOf([copyOf(1)]));
    none.server.setFileStatus(1, null);
    none.el.fail(DECODE);
    await flush();
    expect(none.session.state).toMatchObject({ phase: "ready", reconnecting: true });
  });
  test("a Copy that needs a Fallback is prepared before it is attached; the old Copy is left alone meanwhile", async () => {
    const r = rig(WEB_SETTINGS);
    await playing(r, videoOf([copyOf(1), copyOf(2, { playback: "remux", fallback: { state: "none" } })]));
    r.session.pickCopy(2);
    await flush();
    expect(r.session.state).toMatchObject({ phase: "preparing", shownId: 2 });
    expect(r.session.started).toBe(true); // copy 1 still plays until copy 2 attaches
    expect(r.el.src).toBe("/f/1");
    await r.clock.advance(700);
    expect(r.el.src).toBe("/f/2");
    expect(r.session.state).toMatchObject({ phase: "preparing", copyId: 2 }); // up until the metadata, as before
    r.el.metadata();
    expect(r.session.state.phase).toBe("ready");
  });
});
