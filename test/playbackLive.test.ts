// The Live stream lifecycle through the Playback session (#269, src/shared/playback/session.ts): starting a Live stream
// for a Copy whose Playback profile needs one, the quality pick (Original by default, never remembered), a busy server
// keeping Original, a Live stream failing mid-play falling back to Original, dropping the stream, and no Keyframe poll
// for it. Fake element, in-memory server, fake element-side LiveElement, manual clock (test/helpers/playback.ts).
import { describe, expect, test } from "bun:test";
import { TV_SETTINGS, WEB_SETTINGS, type PlaybackSettings } from "../src/shared/playback/ports";
import { PlaybackSession } from "../src/shared/playback/session";
import type { VideoDto } from "../src/shared/types";
import { tvCopyRules } from "../src/tv/playbackCopies";
import { webCopyRules } from "../src/web/playbackCopies";
import { FakeLive, FakeVideo, ManualClock, MemoryServer, copyOf, flush, videoOf } from "./helpers/playback";

const NETWORK = 2;
const DECODE = 3;
const TV_LIVE_COPY = { tv: { decision: null, order: "live" } } as const;

function rig(settings: PlaybackSettings = WEB_SETTINGS) {
  const el = new FakeVideo();
  const server = settings === WEB_SETTINGS ? MemoryServer.web() : new MemoryServer();
  const clock = new ManualClock();
  const live = new FakeLive();
  const said: string[] = [];
  const tv = settings === TV_SETTINGS;
  const session = new PlaybackSession({ element: el, server, clock, settings, copies: tv ? tvCopyRules : webCopyRules, live, say: (t) => said.push(t) });
  session.resume = { videoId: "v1", duration: () => 600, fallbackPosition: () => 0 };
  // the Player's part: a file under the load token; a Live stream is the session's
  session.hooks = {
    load: (l) => {
      if (!l.live) session.attach({ copyId: l.copyId, at: l.at, play: l.play, announce: l.announce, src: `/f/${l.copyId}`, keyframes: "poll" }, l.token);
    },
  };
  return { el, server, clock, live, session, said };
}
type Rig = ReturnType<typeof rig>;

/** Open `video` at `at` and let its metadata in: playing (or paused) at `at`. */
async function playing(r: Rig, video: VideoDto, at = 42, play = true) {
  r.server.videoAnswer = video;
  r.session.open(video, () => ({ at }), play);
  await flush();
  r.el.metadata(600);
  await flush();
  r.el.paused = !play;
  r.el.currentTime = at;
}

const one = videoOf([copyOf(1)]);
const holders = [{ device: "Living Room TV", title: "Song" }];

describe("a Copy that needs a Live stream", () => {
  test("starts one at Original: the playlist is asked for first, the segment starts stand in for the Keyframe index", async () => {
    const r = rig(TV_SETTINGS);
    r.session.open(videoOf([copyOf(1, { ...TV_LIVE_COPY, durationS: 35 })]), () => ({ at: 12 }));
    await flush();
    expect(r.server.liveAsks).toEqual(["1@orig"]);
    expect(r.live.calls).toEqual(["stop", "start 1@orig from 12"]);
    expect(r.el.src).toBe("/live/1?q=orig");
    expect(r.session.state.quality).toBe("orig");
    expect(r.session.keyframes).toEqual([0, 10, 20, 30]);
    expect(r.server.asked).toEqual([]); // no Keyframe poll for a Live stream
    r.el.metadata(35);
    expect(r.el.currentTime).toBe(12);
    expect(r.session.state.phase).toBe("ready");
  });

  test("a file Copy asks no Live stream and polls the Keyframe index", async () => {
    const r = rig(TV_SETTINGS);
    await playing(r, one);
    expect(r.live.calls).toEqual(["stop"]); // an earlier stream is let go before every load
    expect(r.server.liveAsks).toEqual([]);
    expect(r.server.asked).toEqual([1]);
  });

  test("both Players ask the server for the stream at the load, as well as at the pick (#282)", async () => {
    for (const settings of [WEB_SETTINGS, TV_SETTINGS]) {
      const r = rig(settings);
      await playing(r, one);
      await r.session.pickQuality("720");
      await flush();
      expect(r.server.liveAsks).toEqual(["1@720", "1@720"]); // the pick's ask, then the load's
      expect(r.live.calls.at(-1)).toBe("start 1@720 from 42");
    }
  });

  test("TV: a server too busy for a Copy that needs the stream says so and waits, no Copy playing", async () => {
    const r = rig(TV_SETTINGS);
    r.server.setLive(1, { status: "busy", holders });
    r.session.open(videoOf([copyOf(1, TV_LIVE_COPY)]), () => ({ at: 30 }), false);
    await flush();
    expect(r.session.state.phase).toBe("busy");
    expect(r.session.state.busy).toBe("The server is busy streaming to Living Room TV (Song)");
    expect(r.session.state.hold).toBe(30);
    expect(r.session.state).toMatchObject({ copyId: null, shownId: 1 }); // no Copy playing; the picker still marks it
    expect(r.live.calls).toEqual(["stop"]); // nothing started
    // asked again (the Player's library poll): it plays from the kept place, and the message is gone
    r.server.setLive(1, { status: "ok" });
    void r.session.openCopy(1, 30, false);
    await flush();
    expect(r.live.calls.at(-1)).toBe("start 1@orig from 30");
    expect(r.session.state.busy).toBeNull();
  });
});

describe("picking a quality", () => {
  test("reloads the same Copy at the same place and play state; Original is the default", async () => {
    const r = rig();
    await playing(r, one, 42, true);
    expect(r.session.state.quality).toBe("orig");
    await r.session.pickQuality("720");
    await flush();
    expect(r.session.state.quality).toBe("720");
    expect(r.said.at(-1)).toBe("Quality: 720p");
    expect(r.el.src).toBe("/live/1?q=720");
    expect(r.session.pending).toEqual({ at: 42, play: true, announce: false });
    r.el.metadata(600);
    expect(r.el.currentTime).toBe(42);
    expect(r.el.calls.at(-1)).toBe("play");
    // back to Original: the stream is dropped, the file plays from the same place again
    r.el.currentTime = 99;
    await r.session.pickQuality("orig");
    await flush();
    expect(r.live.calls.at(-1)).toBe("stop");
    expect(r.el.src).toBe("/f/1");
    expect(r.session.pending.at).toBe(99);
  });

  test("a paused play stays paused", async () => {
    const r = rig();
    await playing(r, one, 42, false);
    await r.session.pickQuality("480");
    await flush();
    expect(r.session.pending).toEqual({ at: 42, play: false, announce: false });
  });

  test("writes Resume first, and picking the quality it already has does nothing", async () => {
    const r = rig();
    await playing(r, one);
    await r.session.pickQuality("orig");
    expect(r.server.liveAsks).toEqual([]);
    await r.session.pickQuality("720");
    expect(r.server.resumes.map((w) => w.resumeS)).toEqual([42]);
  });

  test("the pick is never remembered: another Video opens at Original", async () => {
    const r = rig();
    await playing(r, one);
    await r.session.pickQuality("720");
    await flush();
    r.session.close();
    const r2 = rig();
    await playing(r2, one);
    expect(r2.session.state.quality).toBe("orig");
  });

  test("another Copy keeps the pick when it offers it, else plays at Original", async () => {
    const r = rig();
    const v = videoOf([copyOf(1), copyOf(2, { height: 360, width: 640 }), copyOf(3, { height: 1080 })]);
    await playing(r, v);
    await r.session.pickQuality("480");
    await flush();
    r.session.pickCopy(3);
    await flush();
    expect(r.session.state.quality).toBe("480"); // Copy 3 is 1080p: 480p is offered
    r.session.pickCopy(2);
    await flush();
    expect(r.session.state.quality).toBe("orig"); // Copy 2 is 360p: 480p is not
    expect(r.el.src).toBe("/f/2");
  });

  test("a server too busy to make it keeps Original playing and says who holds the streams", async () => {
    const r = rig();
    await playing(r, one);
    const calls = r.el.calls.length;
    r.server.setLive(1, { status: "busy", holders });
    await r.session.pickQuality("720");
    await flush();
    expect(r.said.at(-1)).toBe("This Mac is busy streaming to Living Room TV (Song)");
    expect(r.session.state.quality).toBe("orig");
    expect(r.el.src).toBe("/f/1");
    expect(r.el.calls.length).toBe(calls); // the element was left alone
    expect(r.live.calls).toEqual(["stop"]);
  });

  test("web names the Home Server when it is the busy one, TV says 'The server'", async () => {
    const r = rig();
    const v = videoOf([], { homeCopies: [copyOf(-5)] });
    await playing(r, v);
    r.server.setLive(-5, { status: "busy", holders: [] });
    await r.session.pickQuality("720");
    expect(r.said.at(-1)).toBe("The Home Server is busy streaming to other devices");
    const t = rig(TV_SETTINGS);
    await playing(t, one);
    t.server.setLive(1, { status: "busy", holders });
    await t.session.pickQuality("720");
    expect(t.said.at(-1)).toBe("The server is busy streaming to Living Room TV (Song)");
  });

  test("a refused stream is said with the server's reason, on both Players, and the play goes on (#282)", async () => {
    for (const settings of [WEB_SETTINGS, TV_SETTINGS]) {
      const r = rig(settings);
      await playing(r, one);
      r.server.setLive(1, { status: "refused", reason: "ffmpeg missing" });
      await r.session.pickQuality("720");
      expect(r.said.at(-1)).toBe("720p is not available: ffmpeg missing");
      expect(r.session.state.quality).toBe("orig");
      expect(r.el.src).toBe("/f/1");
    }
  });

  test("a pick answered busy at the load plays the Copy as it is, said, at the same place, on both Players (#282)", async () => {
    for (const [settings, name] of [[WEB_SETTINGS, "This Mac"], [TV_SETTINGS, "The server"]] as const) {
      const r = rig(settings);
      await playing(r, one);
      r.server.setLive(1, { status: "ok" }, { status: "busy", holders }); // the pick's ask passes, the load's does not
      await r.session.pickQuality("720");
      await flush();
      expect(r.said).toContain(`${name} is busy streaming to Living Room TV (Song): back to Original`);
      expect(r.session.state.quality).toBe("orig");
      expect(r.el.src).toBe("/f/1");
      expect(r.session.pending.at).toBe(42);
      expect(r.session.state.phase).toBe("loading");
    }
  });

  test("busy is said for 5 s on both Players, and with the server's name when the Player knows it (#282)", async () => {
    const times: Record<string, number | undefined> = {};
    for (const [label, settings] of [["web", WEB_SETTINGS], ["tv", TV_SETTINGS]] as const) {
      const r = rig(settings);
      const ms: (number | undefined)[] = [];
      r.session.say = (_t, m) => ms.push(m);
      await playing(r, one);
      r.server.setLive(1, { status: "busy", holders });
      await r.session.pickQuality("720");
      times[label] = ms.at(-1);
    }
    expect(times).toEqual({ web: 5000, tv: 5000 });
    const named = rig({ ...TV_SETTINGS, live: { serverName: () => "Basement Mac" } });
    await playing(named, one);
    named.server.setLive(1, { status: "busy", holders });
    await named.session.pickQuality("720");
    expect(named.said.at(-1)).toBe("Basement Mac is busy streaming to Living Room TV (Song)");
  });

  test("a pick before the metadata follows the pending load: paused stays paused, playing plays, on both Players (#282)", async () => {
    for (const settings of [WEB_SETTINGS, TV_SETTINGS]) {
      const paused = rig(settings);
      paused.session.open(one, () => ({ at: 20 }), false);
      await flush(); // no metadata yet
      await paused.session.pickQuality("480");
      await flush();
      expect(paused.session.pending).toEqual({ at: 20, play: false, announce: false });
      const going = rig(settings);
      going.session.open(one, () => ({ at: 20 }), true);
      await flush();
      await going.session.pickQuality("480");
      await flush();
      expect(going.session.pending.play).toBe(true);
    }
  });

  test("a browser that plays no Live stream says so and plays Original", async () => {
    const r = rig();
    await playing(r, one);
    r.live.plays = false;
    await r.session.pickQuality("720");
    await flush();
    expect(r.said.at(-1)).toBe("This browser plays no Live stream: back to Original");
    expect(r.session.state.quality).toBe("orig");
    expect(r.el.src).toBe("/f/1");
    expect(r.session.pending.at).toBe(42);
  });
});

describe("a Live stream failing mid-play", () => {
  async function onStream(r: Rig) {
    await playing(r, one, 42);
    await r.session.pickQuality("720");
    await flush();
    r.el.metadata(600);
    await flush();
    r.el.paused = false;
    r.el.currentTime = 123;
  }

  test("web: falls back to Original at the same position, said", async () => {
    const r = rig();
    await onStream(r);
    r.el.fail(NETWORK);
    await flush();
    expect(r.said.at(-1)).toBe("The 720p Live stream stopped: back to Original");
    expect(r.session.state.quality).toBe("orig");
    expect(r.el.src).toBe("/f/1");
    expect(r.session.pending).toEqual({ at: 123, play: true, announce: false });
  });

  test("web: hls.js giving up (no element error) falls back the same way", async () => {
    const r = rig();
    await onStream(r);
    r.live.fatal!();
    await flush();
    expect(r.session.state.quality).toBe("orig");
    expect(r.session.pending.at).toBe(123);
  });

  test("web: a busy server is named", async () => {
    const r = rig();
    await onStream(r);
    r.server.setLive(1, { status: "busy", holders });
    r.el.fail(NETWORK);
    await flush();
    expect(r.said.at(-1)).toBe("This Mac is busy streaming to Living Room TV (Song): back to Original");
    expect(r.session.state.quality).toBe("orig");
  });

  test("an answer that comes after the user went back to Original is dropped", async () => {
    const r = rig();
    await onStream(r);
    r.server.hold = true;
    r.live.fatal!(); // the server is asked what happened ...
    await flush();
    await r.session.pickQuality("orig"); // ... and meanwhile the user picks Original
    r.server.release();
    await flush();
    expect(r.session.state.quality).toBe("orig");
    expect(r.said.some((t) => t.includes("stopped"))).toBe(false);
  });

  test("TV: falls back to Original at the same position, said, as the desktop does (#282)", async () => {
    const r = rig(TV_SETTINGS);
    await onStream(r);
    r.el.fail(NETWORK);
    await flush();
    expect(r.said.at(-1)).toBe("The 720p Live stream stopped: back to Original");
    expect(r.session.state.quality).toBe("orig");
    expect(r.el.src).toBe("/f/1");
    expect(r.session.pending).toEqual({ at: 123, play: true, announce: false });
    expect(r.server.videoAsks).toEqual([]); // not the retry policy
  });

  test("TV: a Copy that needs the stream keeps the retry policy; the pick stays (#282)", async () => {
    const r = rig(TV_SETTINGS);
    const v = videoOf([copyOf(1, TV_LIVE_COPY)]);
    await playing(r, v, 42);
    await r.session.pickQuality("720");
    await flush();
    r.el.metadata(600);
    await flush();
    r.el.paused = false;
    r.el.currentTime = 80;
    r.server.videoAnswer = v;
    r.el.fail(NETWORK);
    await r.clock.advance(1500);
    expect(r.session.state.quality).toBe("720");
    expect(r.live.calls.at(-1)).toBe("start 1@720 from 80");
    expect(r.said.some((t) => t.includes("stopped"))).toBe(false);
  });
});

describe("a busy server asked again (#282)", () => {
  test("once per library poll, not on entering busy and not at every render", async () => {
    const r = rig(TV_SETTINGS);
    const v = videoOf([copyOf(1, TV_LIVE_COPY)]);
    r.server.setLive(1, { status: "busy", holders });
    r.session.open(v, () => ({ at: 30 }), false);
    await flush();
    expect(r.session.state.phase).toBe("busy");
    expect(r.server.liveAsks).toEqual(["1@orig"]);
    // the Player's effect re-runs on entering busy with the same Video: no ask
    r.session.copiesChanged(v, false);
    await flush();
    expect(r.server.liveAsks).toEqual(["1@orig"]);
    // a library poll brings a new Video: one ask, still busy; the effect re-running for the phase asks nothing more
    const polled = videoOf([copyOf(1, TV_LIVE_COPY)]);
    r.session.copiesChanged(polled, false);
    await flush();
    expect(r.server.liveAsks).toEqual(["1@orig", "1@orig"]);
    expect(r.session.state.phase).toBe("busy");
    r.session.copiesChanged(polled, false);
    await flush();
    expect(r.server.liveAsks.length).toBe(2);
    // the next poll, the server free: it plays from the kept place
    r.server.setLive(1, { status: "ok" });
    r.session.copiesChanged(videoOf([copyOf(1, TV_LIVE_COPY)]), false);
    await flush();
    expect(r.live.calls.at(-1)).toBe("start 1@orig from 30");
    expect(r.session.state.busy).toBeNull();
  });
});

describe("dropping the stream", () => {
  test("close() lets go of it", async () => {
    const r = rig();
    await playing(r, one);
    await r.session.pickQuality("720");
    await flush();
    const before = r.live.calls.length;
    r.session.close();
    expect(r.live.calls.slice(before)).toEqual(["stop"]);
  });

  test("every new load drops the old stream first", async () => {
    const r = rig();
    await playing(r, one);
    await r.session.pickQuality("720");
    await flush();
    expect(r.live.calls.slice(-2)).toEqual(["stop", "start 1@720 from 42"]);
  });

  test("a Live stream failing over to no Copy is dropped with the element emptied", async () => {
    const r = rig(TV_SETTINGS);
    r.server.setLive(1, { status: "ok" });
    r.session.open(videoOf([copyOf(1, TV_LIVE_COPY)]), () => ({ at: 5 }));
    await flush();
    r.el.metadata(600);
    r.server.videoAnswer = videoOf([copyOf(1, TV_LIVE_COPY)]);
    r.el.fail(DECODE); // an ordinary media error: one retry, then the Copy is lost with nothing to fail over to
    await flush();
    await r.clock.advance(1500);
    r.el.fail(DECODE);
    await flush();
    expect(r.live.calls.at(-1)).toBe("stop");
    expect(r.session.state.phase).toBe("failed");
  });
});
