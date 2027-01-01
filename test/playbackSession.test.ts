// The Playback session core (#266, src/shared/playback/session.ts): the load token, attaching a Copy at a position
// with play/pause pending until its metadata, and the Keyframe index poll. Through the session's interface only, with
// a fake element, an in-memory server and a manual clock (test/helpers/playback.ts).
import { describe, expect, test } from "bun:test";
import { KEYFRAME_POLL_MS, KEYFRAME_TRIES, TV_SETTINGS, WEB_SETTINGS, type PlaybackSettings } from "../src/shared/playback/ports";
import { PlaybackSession, type PlaybackHooks, type PlaybackState } from "../src/shared/playback/session";
import { tvCopyRules } from "../src/tv/playbackCopies";
import { webCopyRules } from "../src/web/playbackCopies";
import { FakeVideo, ManualClock, MemoryServer, copyOf, flush, videoOf } from "./helpers/playback";

function rig(settings: PlaybackSettings = TV_SETTINGS, hooks?: PlaybackHooks) {
  const el = new FakeVideo();
  const server = settings === WEB_SETTINGS ? MemoryServer.web() : new MemoryServer();
  const clock = new ManualClock();
  const session = new PlaybackSession({ element: el, server, clock, settings, hooks });
  const seen: PlaybackState[] = [];
  session.subscribe((s) => seen.push(s));
  return { el, server, clock, session, seen };
}

describe("attaching a Copy at a position", () => {
  test("the source loads at once; the position and play wait for the metadata", async () => {
    const { el, session } = rig();
    session.attach({ copyId: 7, at: 42, play: true, src: "/api/copies/7/file" });
    expect(el.src).toBe("/api/copies/7/file");
    expect(el.calls).toEqual(["load /api/copies/7/file"]);
    expect(el.currentTime).toBe(0);
    expect(session.state).toMatchObject({ phase: "loading", copyId: 7, shownId: 7, keyframes: null });
    expect(session.started).toBe(false);
    expect(session.pending).toEqual({ at: 42, play: true, announce: false });

    el.metadata(600);
    expect(el.currentTime).toBe(42);
    expect(session.started).toBe(true);
    expect(session.state.phase).toBe("ready");
    expect(el.calls).toEqual(["load /api/copies/7/file", "play"]);
    await flush();
    expect(el.paused).toBe(false);
  });

  test("paused stays paused; position 0 leaves the playhead alone; past the end is clamped", () => {
    const a = rig();
    a.session.attach({ copyId: 1, at: 0, play: false, src: "/a" });
    a.el.currentTime = 3; // the element's own value: untouched at 0
    a.el.metadata(100);
    expect(a.el.currentTime).toBe(3);
    expect(a.el.calls).not.toContain("play");
    expect(a.session.state.phase).toBe("ready");

    const b = rig();
    b.session.attach({ copyId: 1, at: 500, play: false, src: "/a" });
    b.el.metadata(100);
    expect(b.el.currentTime).toBe(100);
  });

  test("hooks run in order: prime before the seek, started once ready and before play, playRefused on a refusal", async () => {
    const order: string[] = [];
    const { el, session } = rig(TV_SETTINGS, {
      prime: (p) => order.push(`prime ${p.at} t=${el.currentTime}`),
      started: (p) => order.push(`started ${p.at} ${session.state.phase} plays=${el.calls.includes("play")} announce=${p.announce}`),
      playRefused: () => order.push("refused"),
    });
    el.refusePlay = true;
    session.attach({ copyId: 3, at: 10, play: true, announce: true, src: "/x" });
    el.metadata();
    await flush();
    expect(order).toEqual(["prime 10 t=0", "started 10 ready plays=false announce=true", "refused"]);
  });

  test("hooks reassigned later are the ones called (the Players set them each render)", () => {
    const { el, session } = rig();
    let n = 0;
    session.attach({ copyId: 1, at: 0, play: false, src: "/a" });
    session.hooks = { started: () => n++ };
    el.metadata();
    expect(n).toBe(1);
  });

  test("setPending moves where the next metadata starts (a retry, a new element)", () => {
    const { el, session } = rig();
    session.attach({ copyId: 1, at: 5, play: true, src: "/a" });
    session.setPending({ at: 20, play: false, announce: false });
    el.metadata();
    expect(el.currentTime).toBe(20);
    expect(el.calls).not.toContain("play");
  });

  test("each metadata applies the pending position again (a reload of the same Copy)", () => {
    const { el, session } = rig();
    session.attach({ copyId: 1, at: 5, play: false, src: "/a" });
    el.metadata();
    el.currentTime = 50;
    session.attach({ copyId: 1, at: 50, play: false, src: "/a" });
    expect(session.started).toBe(false);
    el.metadata();
    expect(el.currentTime).toBe(50);
    expect(session.started).toBe(true);
  });

  test("without a source the element is left alone until the same load is attached again with one (a Live stream asked for first)", () => {
    const { el, session } = rig();
    const token = session.attach({ copyId: 2, at: 0, play: true })!;
    expect(el.calls).toEqual([]);
    expect(session.state.phase).toBe("loading");
    session.attach({ copyId: 2, at: 0, play: true, src: "/live/2/720p.m3u8", keyframes: [0, 6, 12] }, token);
    expect(el.src).toBe("/live/2/720p.m3u8");
    expect(session.keyframes).toEqual([0, 6, 12]);
  });

  test("no element: nothing attaches", () => {
    const session = new PlaybackSession({ server: new MemoryServer(), settings: TV_SETTINGS });
    expect(session.attach({ copyId: 1, at: 0, play: true, src: "/a" })).toBeNull();
    expect(session.state.copyId).toBeNull();
  });

  test("subscribers get one snapshot per change; unsubscribe stops them", () => {
    const { el, session, seen } = rig();
    const other: PlaybackState[] = [];
    const off = session.subscribe((s) => other.push(s));
    session.attach({ copyId: 4, at: 0, play: false, src: "/a" });
    off();
    el.metadata();
    expect(seen.at(-1)).toMatchObject({ phase: "ready", copyId: 4 });
    expect(other.every((s) => s.phase === "loading")).toBe(true);
    expect(seen[0]).not.toBe(seen.at(-1)); // a new object each time: Preact sees the change
  });
});

describe("the load token", () => {
  /** A session that records each load's token, as the Player's `load` hook gets it. */
  function opened(settings: PlaybackSettings = TV_SETTINGS) {
    const r = rig(settings, undefined);
    const tokens: number[] = [];
    r.session.hooks = { load: (l) => void tokens.push(l.token) };
    return { ...r, tokens };
  }

  test("a load shows loading and names its Copy; attach without a token begins a new one and the old goes stale", async () => {
    const { session, tokens } = opened();
    await session.openCopy(1, 0, true);
    expect(session.state).toMatchObject({ phase: "loading", copyId: 1, shownId: 1 });
    const t2 = session.attach({ copyId: 2, at: 0, play: true, src: "/b" })!;
    expect(t2).toBe(tokens[0]! + 1);
    expect(session.attach({ copyId: 1, at: 0, play: true, src: "/a" }, tokens[0])).toBeNull(); // stale
  });

  test("attach under the token of the load keeps the phase (a finished preparing stays up until the metadata)", async () => {
    const { el, session, tokens } = opened(WEB_SETTINGS);
    await session.openCopy(5, 3, true);
    session.show("preparing");
    expect(session.attach({ copyId: 5, at: 3, play: true, src: "/c" }, tokens[0])).toBe(tokens[0]!);
    expect(session.state.phase).toBe("preparing");
    el.metadata();
    expect(session.state.phase).toBe("ready");
  });

  test("a stale token attaches nothing and loads nothing", async () => {
    const { el, session, tokens } = opened();
    await session.openCopy(1, 0, true);
    await session.openCopy(2, 0, true);
    expect(session.attach({ copyId: 1, at: 0, play: true, src: "/old", keyframes: [1, 2] }, tokens[0])).toBeNull();
    expect(el.calls).toEqual([]);
    expect(session.keyframes).toBeNull();
    expect(session.state.copyId).toBe(2);
  });

  test("losing the last Copy: pending work is stale, Resume may not be written; TV lets go of the Copy id, web keeps it", () => {
    for (const [settings, rules, kept] of [[TV_SETTINGS, tvCopyRules, null], [WEB_SETTINGS, webCopyRules, 9]] as const) {
      const el = new FakeVideo();
      const session = new PlaybackSession({ element: el, server: new MemoryServer(), clock: new ManualClock(), settings, copies: rules });
      const token = session.attach({ copyId: 9, at: 0, play: false, src: "/a" })!;
      el.metadata();
      session.copiesChanged(videoOf([copyOf(9, { available: false })])); // Root unmounted: none left
      expect(session.attach({ copyId: 9, at: 0, play: false, src: "/a" }, token)).toBeNull(); // stale
      expect(session.started).toBe(false);
      expect(session.state.copyId).toBe(kept);
      expect(session.state.shownId).toBe(9); // the picker still marks it
      expect(session.state.phase).toBe("unavailable");
    }
  });

  test("close: the element's events no longer count and nobody is told", () => {
    const { el, session, seen } = rig();
    session.attach({ copyId: 1, at: 7, play: true, src: "/a" });
    const n = seen.length;
    session.close();
    el.metadata();
    expect(el.listenerCount("loadedmetadata")).toBe(0);
    expect(session.started).toBe(false);
    expect(el.calls).not.toContain("play");
    session.show("failed");
    expect(seen.length).toBe(n);
    expect(session.state.copyId).toBe(1); // the Resume write on leaving still names it
  });

  test("a replaced element's metadata does not count; the new one's does", () => {
    const { el, session } = rig();
    const next = new FakeVideo();
    session.setElement(next);
    session.attach({ copyId: 1, at: 4, play: true, src: "/a" });
    el.metadata();
    expect(session.started).toBe(false);
    expect(el.calls).toEqual([]);
    next.metadata();
    expect(session.started).toBe(true);
    expect(next.currentTime).toBe(4);
  });

  test("events the session does not handle (playing, ended) change nothing; errors are its own (#268)", () => {
    const { el, session, seen } = rig();
    session.attach({ copyId: 1, at: 0, play: true, src: "/a" });
    el.metadata();
    const n = seen.length;
    el.playing();
    el.ended();
    expect(seen.length).toBe(n);
    expect(session.state.phase).toBe("ready");
    expect(el.listenerCount("error")).toBe(1);
    session.close();
    expect(el.listenerCount("error")).toBe(0);
  });
});

describe("the Keyframe index poll", () => {
  test("ready at once: the index lands in the state", async () => {
    const { server, session } = rig();
    server.setKeyframes(7, { state: "ready", keyframes: [0, 2.5, 5] });
    session.attach({ copyId: 7, at: 0, play: true, src: "/a", keyframes: "poll" });
    await flush();
    expect(server.asked).toEqual([7]);
    expect(session.keyframes).toEqual([0, 2.5, 5]);
    expect(session.state.keyframes).toEqual([0, 2.5, 5]);
  });

  test("indexing is asked again every 3 s until ready", async () => {
    const { server, clock, session } = rig();
    server.setKeyframes(7, { state: "indexing" }, { state: "indexing" }, { state: "ready", keyframes: [1] });
    session.attach({ copyId: 7, at: 0, play: true, src: "/a", keyframes: "poll" });
    await flush();
    expect(server.asked.length).toBe(1);
    await clock.advance(KEYFRAME_POLL_MS - 1);
    expect(server.asked.length).toBe(1);
    await clock.advance(1);
    expect(server.asked.length).toBe(2);
    expect(session.keyframes).toBeNull();
    await clock.advance(KEYFRAME_POLL_MS);
    expect(server.asked.length).toBe(3);
    expect(session.keyframes).toEqual([1]);
    expect(clock.waiting).toBe(0);
  });

  test("at most 60 tries, 3 s apart; then seeks stay exact", async () => {
    const { server, clock, session } = rig();
    server.setKeyframes(7, { state: "indexing" });
    session.attach({ copyId: 7, at: 0, play: true, src: "/a", keyframes: "poll" });
    await clock.advance(KEYFRAME_POLL_MS * (KEYFRAME_TRIES + 5));
    expect(KEYFRAME_TRIES).toBe(60);
    expect(KEYFRAME_POLL_MS).toBe(3000);
    expect(server.asked.length).toBe(60);
    expect(session.keyframes).toBeNull();
    expect(clock.waiting).toBe(0);
  });

  test("a Copy that cannot be indexed, or a server that does not answer, stops the poll", async () => {
    for (const answer of [{ state: "none" } as const, "throw" as const]) {
      const { server, clock, session } = rig();
      server.setKeyframes(7, answer);
      session.attach({ copyId: 7, at: 0, play: true, src: "/a", keyframes: "poll" });
      await clock.advance(KEYFRAME_POLL_MS * 3);
      expect(server.asked.length).toBe(1);
      expect(session.keyframes).toBeNull();
    }
  });

  test("a new attach resets the index and the old poll stops, even with an answer in flight", async () => {
    const { server, clock, session } = rig();
    server.setKeyframes(1, { state: "indexing" }, { state: "ready", keyframes: [9, 9] });
    server.setKeyframes(2, { state: "indexing" });
    session.attach({ copyId: 1, at: 0, play: true, src: "/a", keyframes: "poll" });
    await flush();
    server.hold = true;
    await clock.advance(KEYFRAME_POLL_MS); // Copy 1's second ask is out
    session.attach({ copyId: 2, at: 0, play: true, src: "/b", keyframes: "poll" });
    server.hold = false;
    server.release();
    await flush();
    expect(session.keyframes).toBeNull(); // Copy 1's late "ready" does not land on Copy 2
    await clock.advance(KEYFRAME_POLL_MS * 5);
    expect(server.asked.filter((id) => id === 1).length).toBe(2);
  });

  test("a stopped or closed session polls no more (the ask already waiting goes out once, as before, and is dropped)", async () => {
    for (const end of ["stop", "close"] as const) {
      const { server, clock, session } = rig();
      server.setKeyframes(1, { state: "indexing" }, { state: "ready", keyframes: [1] });
      session.attach({ copyId: 1, at: 0, play: true, src: "/a", keyframes: "poll" });
      await flush();
      session[end]();
      await clock.advance(KEYFRAME_POLL_MS * 4);
      expect(server.asked.length).toBe(2);
      expect(session.keyframes).toBeNull();
    }
  });

  test("a Live stream: its segment starts are the index, and the server is not asked", async () => {
    const { server, session } = rig();
    session.attach({ copyId: 3, at: 0, play: true, src: "/live/3.m3u8", keyframes: [0, 6, 12] });
    await flush();
    expect(session.keyframes).toEqual([0, 6, 12]);
    expect(server.asked).toEqual([]);
  });

  test("no keyframes asked: none fetched (the web Player's Live stream before hls.js is up)", async () => {
    const { server, session } = rig(WEB_SETTINGS);
    session.attach({ copyId: 3, at: 0, play: true, src: "/a" });
    await flush();
    expect(server.asked).toEqual([]);
  });
});

describe("hold (Send to TV: the Video went on elsewhere)", () => {
  test("a load still on its way does not start; the next play ends it", async () => {
    const { el, session } = rig(WEB_SETTINGS);
    session.attach({ copyId: 1, at: 5, play: true, src: "/a" });
    session.hold();
    el.metadata(100);
    await flush();
    expect(el.paused).toBe(true);
    expect(el.calls).not.toContain("play");
    session.attach({ copyId: 2, at: 5, play: true, src: "/b" });
    expect(session.pending.play).toBe(false);
    await el.play();
    await flush();
    session.attach({ copyId: 1, at: 5, play: true, src: "/a" });
    expect(session.pending.play).toBe(true);
  });
});
