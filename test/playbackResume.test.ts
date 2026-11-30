// Resume writes through the Playback session (#267, src/shared/playback/session.ts): the 5 s throttle, the write on
// leave and on hidden, nothing before `started` or inside a Playlist, a Home Server Copy named by neither side's
// rule alike, and following another player's position (audit TV-8). Fake element, in-memory server, manual clock.
import { describe, expect, test } from "bun:test";
import { RESUME_INTERVAL_MS } from "../src/shared/resume";
import { TV_SETTINGS, WEB_SETTINGS, type PlaybackSettings } from "../src/shared/playback/ports";
import { PlaybackSession } from "../src/shared/playback/session";
import { FakeVideo, ManualClock, MemoryServer, copyOf, videoOf } from "./helpers/playback";

function rig(settings: PlaybackSettings = TV_SETTINGS, known: number | null = null) {
  const el = new FakeVideo();
  const server = settings === WEB_SETTINGS ? MemoryServer.web() : new MemoryServer();
  const clock = new ManualClock();
  const session = new PlaybackSession({ element: el, server, clock, settings, knownResume: known });
  let lastPos = 0;
  let duration: number | null = 600;
  session.resume = { videoId: "v1", duration: () => duration, fallbackPosition: () => lastPos };
  return { el, server, clock, session, setLast: (n: number) => (lastPos = n), setDuration: (d: number | null) => (duration = d) };
}

/** Attach a Copy at `at`, playing, metadata in: the session is `started`. */
function start(r: ReturnType<typeof rig>, copyId = 7, at = 0) {
  r.session.attach({ copyId, at, play: true, src: `/api/copies/${copyId}/file` });
  r.el.metadata(600);
  r.el.playing();
}

describe("when Resume is written", () => {
  test("nothing before the metadata (started), nothing without a Resume source", () => {
    const r = rig();
    r.session.attach({ copyId: 7, at: 50, play: true, src: "/x" });
    r.session.writeResume();
    r.session.writeResume(true);
    expect(r.server.resumes).toEqual([]);
    r.el.metadata(600);
    r.session.resume = null;
    r.session.writeResume();
    expect(r.server.resumes).toEqual([]);
  });

  test("an event write stores the position as `storedResume` rounds it, and names the Copy", () => {
    const r = rig();
    start(r, 7, 10);
    r.el.currentTime = 123.456;
    r.session.writeResume();
    expect(r.server.resumes).toEqual([{ videoId: "v1", resumeS: 123.46, copyId: 7, leaving: false }]);
  });

  test("within 30 s of the end is stored as finished (0); an unknown duration never is", () => {
    const r = rig();
    start(r);
    r.el.currentTime = 585;
    r.session.writeResume();
    r.setDuration(null);
    r.session.writeResume();
    expect(r.server.resumes.map((w) => w.resumeS)).toEqual([0, 585]);
  });

  test("an element without metadata yet reads the Player's last position", () => {
    const r = rig();
    start(r);
    r.el.readyState = 0;
    r.el.currentTime = 0;
    r.setLast(77);
    r.session.writeResume();
    expect(r.server.resumes[0]!.resumeS).toBe(77);
  });

  test("after stop() nothing is written (no Copy plays: the Resume position is kept as it was)", () => {
    const r = rig(WEB_SETTINGS);
    start(r);
    r.session.copiesChanged(videoOf([copyOf(7, { available: false })])); // the Copy is lost, none left: nothing plays
    const writes = r.server.resumes.length; // the write on losing it
    r.session.writeResume();
    r.session.tickResume();
    expect(r.server.resumes.length).toBe(writes);
  });

  test("no write while a Playlist forbids it; again once it ends", () => {
    const r = rig();
    start(r);
    r.session.allowResume(false);
    r.session.writeResume();
    r.session.tickResume();
    expect(r.server.resumes).toEqual([]);
    r.session.allowResume(true);
    r.session.writeResume();
    expect(r.server.resumes).toHaveLength(1);
  });
});

describe("the 5 s throttle", () => {
  test("the first tick of a play starts the clock; one write per interval while playing", async () => {
    const r = rig();
    start(r);
    r.el.currentTime = 1;
    r.session.tickResume();
    expect(r.server.resumes).toEqual([]);
    await r.clock.advance(RESUME_INTERVAL_MS - 1);
    r.session.tickResume();
    expect(r.server.resumes).toEqual([]);
    await r.clock.advance(1);
    r.el.currentTime = 6;
    r.session.tickResume();
    expect(r.server.resumes.map((w) => w.resumeS)).toEqual([6]);
    await r.clock.advance(2000);
    r.session.tickResume();
    expect(r.server.resumes).toHaveLength(1);
    await r.clock.advance(3000);
    r.session.tickResume();
    expect(r.server.resumes).toHaveLength(2);
  });

  test("an event write restarts the interval; a paused element is not written by the tick", async () => {
    const r = rig();
    start(r);
    r.session.tickResume();
    await r.clock.advance(4000);
    r.session.writeResume(); // a seek, say
    await r.clock.advance(3000);
    r.session.tickResume(); // 7 s since the clock started but only 3 s since the write
    expect(r.server.resumes).toHaveLength(1);
    await r.clock.advance(2000);
    r.el.pause();
    r.session.tickResume();
    expect(r.server.resumes).toHaveLength(1);
  });

  test("restartResumeClock: the next play starts a fresh interval", async () => {
    const r = rig();
    start(r);
    r.session.tickResume();
    await r.clock.advance(6000);
    r.session.restartResumeClock();
    r.session.tickResume(); // starts the clock again, writes nothing
    expect(r.server.resumes).toEqual([]);
  });
});

describe("leaving and hidden", () => {
  test("hidden writes with `leaving` (a beacon on web, a keepalive on TV)", () => {
    const r = rig();
    start(r);
    r.el.currentTime = 30;
    r.session.writeResume(true);
    expect(r.server.resumes).toEqual([{ videoId: "v1", resumeS: 30, copyId: 7, leaving: true }]);
  });

  test("leave() writes the position, then closes: the element's events stop counting", () => {
    const r = rig();
    start(r);
    r.el.currentTime = 42;
    r.session.leave();
    expect(r.server.resumes).toEqual([{ videoId: "v1", resumeS: 42, copyId: 7, leaving: true }]);
    expect(r.el.listenerCount("loadedmetadata")).toBe(0);
  });

  test("leave() before the Copy started writes nothing", () => {
    const r = rig();
    r.session.attach({ copyId: 7, at: 50, play: true, src: "/x" });
    r.session.leave();
    expect(r.server.resumes).toEqual([]);
  });
});

describe("a Home Server Copy", () => {
  test("web names none (copyId null), TV names the Copy", () => {
    for (const [settings, expected] of [[WEB_SETTINGS, null], [TV_SETTINGS, -5]] as const) {
      const r = rig(settings);
      start(r, -5);
      r.el.currentTime = 20;
      r.session.writeResume();
      expect(r.server.resumes[0]).toMatchObject({ resumeS: 20, copyId: expected });
    }
  });

  test("an ordinary Copy is named on both sides", () => {
    for (const settings of [WEB_SETTINGS, TV_SETTINGS]) {
      const r = rig(settings);
      start(r, 9);
      r.session.writeResume();
      expect(r.server.resumes[0]!.copyId).toBe(9);
    }
  });
});

describe("following another player's Resume position (TV-8)", () => {
  async function paused(known: number | null) {
    const r = rig(TV_SETTINGS, known);
    start(r, 7, 100);
    r.el.currentTime = 100;
    r.el.pause();
    await r.clock.advance(10_000);
    return r;
  }

  test("a stored position far from the known one is followed, once", async () => {
    const r = await paused(100);
    expect(r.session.followResume(300)).toBe(300);
    expect(r.session.followResume(300)).toBeNull();
  });

  test("nothing while playing, near the known position, or without a stored one", async () => {
    const r = await paused(100);
    expect(r.session.followResume(100.5)).toBeNull();
    expect(r.session.followResume(null)).toBeNull();
    r.el.playing();
    expect(r.session.followResume(300)).toBeNull();
  });

  test("not within 4 s of this player's own write (a read in flight may carry the older one)", async () => {
    const r = await paused(100);
    r.session.writeResume();
    await r.clock.advance(3999);
    expect(r.session.followResume(300)).toBeNull();
    await r.clock.advance(1);
    expect(r.session.followResume(300)).toBe(300);
  });

  test("not before started, nor while a Playlist forbids Resume", async () => {
    const a = rig(TV_SETTINGS, 100);
    await a.clock.advance(10_000);
    expect(a.session.followResume(300)).toBeNull();
    const b = await paused(100);
    b.session.allowResume(false);
    expect(b.session.followResume(300)).toBeNull();
  });

  test("after adopting, the echo is not written back until this player plays or its user seeks", async () => {
    const r = await paused(100);
    expect(r.session.followResume(300)).toBe(300);
    r.el.currentTime = 300; // the Player's own (internal) seek
    r.session.writeResume();
    r.session.writeResume(true);
    expect(r.server.resumes).toEqual([]);
    r.session.produced(); // the user seeks or plays
    r.session.writeResume();
    expect(r.server.resumes.map((w) => w.resumeS)).toEqual([300]);
  });

  test("setKnown moves what counts as foreign; a finished position (0) elsewhere is adopted too", async () => {
    const r = await paused(100);
    r.session.setKnown(300);
    expect(r.session.followResume(300)).toBeNull();
    expect(r.session.followResume(0)).toBe(0);
  });
});
