// The browser half of Send to TV (tv-spec 12.5): which TVs can play a Video, and the page's one poll of the list.
import { describe, expect, test } from "bun:test";
import { homeOnlyDto, withHome } from "../src/server/homeVideos";
import type { HomeCopyRow, HomeView } from "../src/server/homeServer";
import type { SendTvDto, VideoDto } from "../src/shared/types";
import { createTvPoll, sendLabel, tvsFor, TV_POLL_MS } from "../src/web/sendToTvState";

const here: SendTvDto = { id: "here:1", name: "Samsung TV", server: "here", serverName: "MacBook" };
const home: SendTvDto = { id: "home:2", name: "LG TV", server: "home", serverName: "mini" };

const copy: HomeCopyRow = { id: 3, video_id: "v", youtube_id: null, content_hash: null, size: 1, container: "mp4", video_codec: "h264", audio_codec: "aac", width: 640, height: 360, duration_s: 10, available: 1, playback: "native", rel_path: null } as HomeCopyRow;
const view = (matched: boolean): HomeView => ({ matched: new Map(matched ? [["v", [copy]]] : []), homeOnly: [] });
const video = (available: boolean) => ({ id: "v", available }) as VideoDto;
const ids = (v: VideoDto) => tvsFor(v, [here, home]).map((t) => t.id);

describe("tvsFor", () => {
  test("a Video only on this Mac goes to this Mac's TVs", () => {
    expect(ids(withHome(video(true), view(false), "mini"))).toEqual(["here:1"]);
  });
  test("a Video here and on the Home Server goes to both", () => {
    expect(ids(withHome(video(true), view(true), "mini"))).toEqual(["here:1", "home:2"]);
  });
  test("a Home Server Copy does not make a TV here able to play it", () => {
    expect(ids(withHome(video(false), view(true), "mini"))).toEqual(["home:2"]);
    const only = homeOnlyDto({ row: { id: "v", youtube_id: null, shared: 0, title: "t", title_latin: null, type: "song", created_at: "", thumb: null }, copies: [copy], chapters: [] } as unknown as HomeView["homeOnly"][number], "mini");
    expect(ids(only)).toEqual(["home:2"]);
  });
  test("nothing playable anywhere: no TV, so no button", () => {
    expect(ids(video(false))).toEqual([]);
    expect(ids({ ...video(false), homeCopies: [] })).toEqual([]);
  });
  test("no TV connected: none", () => {
    expect(tvsFor(video(true), [])).toEqual([]);
  });
});

test("the button's name says the TV when there is one", () => {
  expect(sendLabel([here])).toBe("Play on Samsung TV");
  expect(sendLabel([here, home])).toBe("Play on a TV");
});

describe("the poll", () => {
  function rig() {
    const state = { visible: true, reads: 0, answer: [here] as SendTvDto[] | Error, timers: new Set<() => void>(), watcher: null as (() => void) | null };
    const poll = createTvPoll({
      list: async () => {
        state.reads++;
        if (state.answer instanceof Error) throw state.answer;
        return state.answer.map((t) => ({ ...t }));
      },
      visible: () => state.visible,
      watch: (f) => ((state.watcher = f), () => void (state.watcher = null)),
      later: (f, ms) => {
        expect(ms).toBe(TV_POLL_MS);
        state.timers.add(f);
        return () => void state.timers.delete(f);
      },
    });
    const tick = async () => {
      for (const f of [...state.timers]) (state.timers.delete(f), f());
      await Bun.sleep(0);
    };
    return { state, poll, tick };
  }

  test("one read and one timer however many buttons; none once the last goes", async () => {
    const { state, poll } = rig();
    const offs = [poll.subscribe(() => {}), poll.subscribe(() => {}), poll.subscribe(() => {})];
    await Bun.sleep(0);
    expect(state.reads).toBe(1);
    expect(state.timers.size).toBe(1);
    for (const off of offs) off();
    expect(state.timers.size).toBe(0);
    expect(state.watcher).toBeNull();
  });

  test("subscribers hear only of a change", async () => {
    const { state, poll, tick } = rig();
    let heard = 0;
    poll.subscribe(() => heard++);
    await Bun.sleep(0);
    expect(heard).toBe(1);
    const first = poll.current();
    await tick();
    expect(state.reads).toBe(2);
    expect(heard).toBe(1);
    expect(poll.current()).toBe(first);
    state.answer = [here, home];
    await tick();
    expect(heard).toBe(2);
    state.answer = new Error("down");
    await tick();
    expect(poll.current()).toEqual([]);
    expect(heard).toBe(3);
  });

  test("nothing while the tab is hidden; a read as soon as it is shown", async () => {
    const { state, poll } = rig();
    state.visible = false;
    poll.subscribe(() => {});
    await Bun.sleep(0);
    expect(state.reads).toBe(0);
    state.visible = true;
    state.watcher!();
    await Bun.sleep(0);
    expect(state.reads).toBe(1);
    state.visible = false;
    state.watcher!();
    expect(state.timers.size).toBe(0);
  });
});
