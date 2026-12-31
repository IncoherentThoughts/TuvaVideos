// Spec 4.8, issue #356: deleted Videos, Chapter Entries opened from elsewhere, Back and Forward.
import { describe, expect, test } from "bun:test";
import { advance, current, followAddress, jumpTo, playableIn, startPlaylist, stepBack, type Entry, type Playlist } from "../src/shared/playlist";
import { settleOpening } from "../src/shared/playlistPlayer";
import { matchRoute } from "../src/web/router";

const seqPl = (entries: Entry[], startAt = 0): Playlist => startPlaylist(entries, { source: "library", shuffled: false, startAt });
const lib = (...ids: string[]) => new Map(ids.map((id) => [id, { available: true }]));

describe("a Video deleted from the library", () => {
  const pl = seqPl([{ videoId: "a" }, { videoId: "gone" }, { videoId: "c" }]);

  test("is skipped forward and back like an unavailable one", () => {
    const playable = playableIn(lib("a", "c"));
    expect(current(advance(pl, playable).pl)).toEqual({ videoId: "c" });
    expect(current(stepBack(jumpTo(pl, 2), playable))).toEqual({ videoId: "a" });
  });

  test("an unavailable one is still skipped", () => {
    const videos = new Map([["a", { available: true }], ["gone", { available: false }], ["c", { available: true }]]);
    expect(playableIn(videos)("gone")).toBe(false);
  });

  test("while the library loads nothing counts as deleted", () => {
    expect(playableIn(null)("gone")).toBe(true);
  });
});

describe("the Playlist follows the address", () => {
  // two Chapters of one Video, and the Video itself
  const pl = seqPl([{ videoId: "v", chapterId: "one" }, { videoId: "v", chapterId: "two" }, { videoId: "v" }, { videoId: "w" }]);

  test("Back and Forward go to the Entry the history entry was made for", () => {
    const at2 = jumpTo(pl, 2);
    expect(followAddress(at2, "v", 0)!.cursor).toBe(0);
    expect(followAddress(at2, "v", 1)!.cursor).toBe(1);
    expect(followAddress(jumpTo(pl, 3), "v", 2)!.cursor).toBe(2);
  });

  test("without one, or with one that is not this Video's, as opening the Video does", () => {
    expect(followAddress(jumpTo(pl, 1), "v")!.cursor).toBe(1);
    expect(followAddress(jumpTo(pl, 1), "v", 3)!.cursor).toBe(1);
    expect(followAddress(jumpTo(pl, 3), "v", 99)!.cursor).toBe(0);
    expect(followAddress(pl, "elsewhere", 1)).toBeNull();
  });

  test("the address carries the Entry kept in its history entry", () => {
    expect(matchRoute({ path: "/play/00000000-0000-4000-8000-000000000001", search: "?t=10", entry: 2 })).toMatchObject({ name: "play", t: 10, entry: 2 });
  });
});

describe("opening a Video at its Chapter Entry", () => {
  const chapters = [{ id: "one", startS: 30 }, { id: "two", startS: 40 }];
  const pl = seqPl([{ videoId: "v", chapterId: "one" }]);

  test("keeps the Chapter Entry without ?t=, and with a ?t= before its end", () => {
    expect(settleOpening(pl, chapters, 60, null)).toBe(pl);
    expect(settleOpening(pl, chapters, 60, 5)).toBe(pl);
    expect(settleOpening(pl, chapters, 60, 39)).toBe(pl);
  });

  test("a ?t= past its end wins: it becomes a Video Entry", () => {
    expect(current(settleOpening(pl, chapters, 60, 45))).toEqual({ videoId: "v" });
  });

  test("a deleted Chapter widens to the Video", () => {
    expect(current(settleOpening(pl, [chapters[1]!], 60, null))).toEqual({ videoId: "v" });
  });
});
