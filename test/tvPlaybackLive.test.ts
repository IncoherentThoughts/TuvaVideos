// The TV's LiveElement (src/tv/playbackLive.ts, #316): native HLS on Samsung and LG, hls.js in the Google TV app, one
// hls.js instance at a time, and hls.js giving up reaching the Playback session as an element error. The real hls.js
// with the members that need a browser spied out.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import Hls from "hls.js/light";
import { TV_SETTINGS } from "../src/shared/playback/ports";
import { PlaybackSession } from "../src/shared/playback/session";
import { tvCopyRules } from "../src/tv/playbackCopies";
import { mediaCors } from "../src/tv/data";
import { createTvLiveElement } from "../src/tv/playbackLive";
import { FakeVideo, ManualClock, MemoryServer, copyOf, flush, videoOf } from "./helpers/playback";

/** A FakeVideo that claims native HLS (as WebView may) and can be sent events as a real element is. */
class WebViewVideo extends FakeVideo {
  canPlayType = () => "maybe";
  dispatchEvent(e: Event) {
    this.emit(e.type);
    return true;
  }
}

const g = globalThis as { window?: unknown };
let before: unknown;
let made: Hls[] = [];
let destroyed: Hls[] = [];
let loaded: string[] = [];
let spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  before = g.window;
  made = [];
  destroyed = [];
  loaded = [];
  spies = [
    spyOn(Hls, "isSupported").mockReturnValue(true),
    spyOn(Hls.prototype, "loadSource").mockImplementation(function (u: string) {
      loaded.push(u);
    }),
    spyOn(Hls.prototype, "attachMedia").mockImplementation(function (this: Hls, m: unknown) {
      made.push(this);
      (m as FakeVideo).src = "blob:mse";
    }),
    spyOn(Hls.prototype, "destroy").mockImplementation(function (this: Hls) {
      destroyed.push(this);
    }),
  ];
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
  if (before === undefined) delete g.window;
  else g.window = before;
});

const googleTv = () => void (g.window = { TuvaAndroid: {} });
const fatal = (h: Hls, type = Hls.ErrorTypes.NETWORK_ERROR) => h.trigger(Hls.Events.ERROR, { fatal: true, type } as never);
const none = () => {};

describe("the choice", () => {
  test("Samsung and LG keep native HLS: the playlist is the element's src", () => {
    g.window = {};
    const el = new WebViewVideo();
    expect(createTvLiveElement().start(el, 1, "720", 12, none)).toBe(true);
    expect(el.src).toEndWith("/live/1/index.m3u8?q=720");
    expect(el.calls).toEqual([`load ${el.src}`]);
    expect(made).toEqual([]);
  });

  test("Google TV uses hls.js, even where the WebView claims native HLS, with simple requests and no worker", () => {
    googleTv();
    const el = new WebViewVideo();
    expect(createTvLiveElement().start(el, 1, "orig", 12, none)).toBe(true);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEndWith("/live/1/index.m3u8?q=orig");
    expect(el.src).toBe("blob:mse");
    expect(made[0]!.config).toMatchObject({ enableWorker: false, startPosition: 12 });
    expect(made[0]!.config.xhrSetup).toBeUndefined();
  });

  test("Google TV without Media Source Extensions: no Live stream", () => {
    googleTv();
    spies.push(spyOn(Hls, "isSupported").mockReturnValue(false));
    expect(createTvLiveElement().start(new WebViewVideo(), 1, "orig", 0, none)).toBe(false);
  });
});

describe("a plain file's CORS", () => {
  // without it, Web Audio plays a Copy with saved Audio settings as silence in the Google TV app (#317)
  test("asked for on Google TV only", () => {
    g.window = {};
    expect(mediaCors()).toBeUndefined();
    googleTv();
    expect(mediaCors()).toBe("anonymous");
  });
});

describe("letting go", () => {
  test("stop() destroys the instance, once", () => {
    googleTv();
    const live = createTvLiveElement();
    live.start(new WebViewVideo(), 1, "orig", 0, none);
    live.stop();
    live.stop();
    expect(destroyed).toEqual(made);
  });

  test("a start on another Copy, quality or element destroys the one before", () => {
    googleTv();
    const live = createTvLiveElement();
    const el = new WebViewVideo();
    live.start(el, 1, "orig", 0, none);
    live.start(el, 1, "720", 30, none);
    live.start(new WebViewVideo(), 2, "orig", 30, none);
    expect(made).toHaveLength(3);
    expect(destroyed).toEqual(made.slice(0, 2));
  });
});

describe("a fatal error", () => {
  /** A session playing a Video on Google TV, as the TV Player wires it. */
  async function session(tv: object | undefined) {
    googleTv();
    const el = new WebViewVideo();
    const server = new MemoryServer();
    const clock = new ManualClock();
    const said: string[] = [];
    const s = new PlaybackSession({ element: el, server, clock, settings: TV_SETTINGS, copies: tvCopyRules, live: createTvLiveElement(), say: (t) => said.push(t) });
    s.hooks = {
      load: (l) => {
        if (!l.live) s.attach({ copyId: l.copyId, at: l.at, play: l.play, src: `/f/${l.copyId}`, keyframes: "poll" }, l.token);
      },
    };
    const video = videoOf([copyOf(1, tv ? { tv: tv as never } : {})]);
    server.videoAnswer = video;
    s.open(video, () => ({ at: 40 }));
    await flush();
    return { s, el, server, clock, said };
  }

  test("a picked quality falls back to Original at the same place", async () => {
    const r = await session(undefined);
    await r.s.pickQuality("720");
    await flush();
    r.el.metadata(600);
    r.el.currentTime = 55;
    fatal(made[0]!);
    await flush();
    expect(r.said.at(-1)).toBe("The 720p Live stream stopped: back to Original");
    expect(r.s.state.quality).toBe("orig");
    expect(r.el.src).toBe("/f/1");
    expect(r.s.pending.at).toBe(55);
    expect(destroyed).toEqual(made);
    expect(r.el.error).toBeNull();
  });

  test("a Copy that plays only as a Live stream goes through the retry policy: a new instance at the same place", async () => {
    const r = await session({ decision: null, order: "live" });
    r.el.metadata(600);
    r.el.currentTime = 80;
    fatal(made[0]!);
    await r.clock.advance(1500);
    expect(made).toHaveLength(2);
    expect(destroyed).toEqual([made[0]!]);
    expect(made[1]!.config.startPosition).toBe(80);
  });

  test("an element that has its own error is not reported twice", async () => {
    const r = await session({ decision: null, order: "live" });
    let errors = 0;
    r.el.addEventListener("error", () => errors++);
    r.el.error = { code: 3 };
    fatal(made[0]!, Hls.ErrorTypes.MEDIA_ERROR);
    expect(errors).toBe(0);
  });

  test("an error that is not fatal is hls.js's own to handle", async () => {
    const r = await session({ decision: null, order: "live" });
    let errors = 0;
    r.el.addEventListener("error", () => errors++);
    made[0]!.trigger(Hls.Events.ERROR, { fatal: false, type: Hls.ErrorTypes.NETWORK_ERROR } as never);
    expect(errors).toBe(0);
  });
});
