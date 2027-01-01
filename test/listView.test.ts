// The list screens' filter/sort state and its URL form (Artists, Songs, Favorites), plus the shared matching helpers.
import { describe, expect, test } from "bun:test";
import {
  artistsQuery, cmpNullsLast, defaultArtistsState, defaultFavoritesState, defaultSongsState, favoritesQuery, nameMatches,
  parseArtistsSearch, parseFavoritesSearch, parseSongsSearch, songsQuery, artistTotals, viewArtists, viewFavorites,
} from "../src/shared/listView";
import type { ArtistDto, FavoriteItem, VideoDto } from "../src/shared/types";

describe("list view state", () => {
  test("defaults round-trip to an empty query", () => {
    expect(artistsQuery(defaultArtistsState())).toBe("");
    expect(songsQuery(defaultSongsState())).toBe("");
    expect(favoritesQuery(defaultFavoritesState())).toBe("");
    expect(parseArtistsSearch("")).toEqual(defaultArtistsState());
    expect(parseSongsSearch("")).toEqual(defaultSongsState());
    expect(parseFavoritesSearch("")).toEqual(defaultFavoritesState());
  });
  test("Artists: name, kind, sort with its natural direction; a reversed direction is written", () => {
    const st = parseArtistsSearch("?q=alash&kind=local&sort=videos");
    expect(st).toEqual({ q: "alash", kind: "local", sort: "videos", dir: "desc" });
    expect(artistsQuery(st)).toBe("?q=alash&sort=videos&kind=local");
    expect(defaultArtistsState()).toMatchObject({ sort: "views", dir: "desc" });
    // addresses from before views was the default still name their sort
    expect(parseArtistsSearch("?sort=name")).toMatchObject({ sort: "name", dir: "asc" });
    expect(parseArtistsSearch("?sort=added")).toMatchObject({ sort: "added", dir: "desc" });
    for (const sort of ["duration", "played"] as const) expect(parseArtistsSearch(`?sort=${sort}`).sort).toBe(sort);
    expect(parseArtistsSearch("?sort=videos&dir=asc").dir).toBe("asc");
    expect(artistsQuery({ ...st, dir: "asc" })).toContain("dir=asc");
    expect(parseArtistsSearch("?kind=bogus&sort=bogus")).toEqual(defaultArtistsState());
    // the retired Mirror name still opens the archive chip, and is written back as `archive`
    expect(parseArtistsSearch("?kind=mirror").kind).toBe("archive");
    expect(artistsQuery(parseArtistsSearch("?kind=mirror"))).toBe("?kind=archive");
    expect(parseArtistsSearch("?kind=archive").kind).toBe("archive");
  });
  test("Songs: lyrics flag and sorts", () => {
    expect(parseSongsSearch("?lyrics=1&sort=chapters")).toEqual({ q: "", lyricsOnly: true, sort: "chapters", dir: "desc" });
    expect(songsQuery({ q: "sary", lyricsOnly: true, sort: "name", dir: "desc" })).toBe("?q=sary&dir=desc&lyrics=1");
  });
  test("Favorites: show, types, availability, sort; unknown types dropped; commas unescaped", () => {
    const st = parseFavoritesSearch("?show=chapters&type=song,bogus,concert&available=1&sort=title");
    expect(st).toEqual({ q: "", show: "chapters", types: ["song", "concert"], availableOnly: true, sort: "title", dir: "asc" });
    expect(favoritesQuery(st)).toBe("?show=chapters&type=song,concert&available=1&sort=title");
  });
  test("Favorites: views by default; the Library's sorts plus date starred", () => {
    expect(defaultFavoritesState()).toMatchObject({ sort: "views", dir: "desc" });
    for (const sort of ["starred", "title", "duration", "added", "played"] as const) expect(parseFavoritesSearch(`?sort=${sort}`).sort).toBe(sort);
    expect(favoritesQuery(parseFavoritesSearch("?sort=starred"))).toBe("?sort=starred");
    expect(favoritesQuery(parseFavoritesSearch("?sort=views"))).toBe("");
  });
  test("nameMatches folds both sides; empty matches all", () => {
    expect(nameMatches("", null)).toBe(true);
    expect(nameMatches("saryg", "Сарыглар")).toBe(true);
    expect(nameMatches("хомей", null, "Khomei")).toBe(true);
    expect(nameMatches("zzz", "Alash", "Алаш")).toBe(false);
  });
  test("cmpNullsLast keeps missing values last in either direction", () => {
    expect([3, null, 1].sort((a, b) => cmpNullsLast(a, b, 1))).toEqual([1, 3, null]);
    expect([3, null, 1].sort((a, b) => cmpNullsLast(a, b, -1))).toEqual([3, 1, null]);
    expect(cmpNullsLast("a", "b", -1)).toBe(1);
  });
});

const video = (id: string, over: Partial<VideoDto> = {}): VideoDto =>
  ({ id, title: id, titleLatin: null, type: "song", available: true, durationS: 100, viewCount: 0, lastPlayedAt: null, addedAt: "2026-01-01", createdAt: "2026-01-01", artists: [], ...over }) as VideoDto;

describe("Favorites order", () => {
  const a = video("a", { viewCount: 5, durationS: 10, addedAt: "2026-01-01", lastPlayedAt: "2026-03-01" });
  const b = video("b", { viewCount: 1, durationS: 30, addedAt: "2026-03-01", lastPlayedAt: "2026-04-01" });
  const c = video("c", { addedAt: "2026-02-01", durationS: 20 });
  const items: FavoriteItem[] = [
    { kind: "video", favoritedAt: "2026-05-01", video: c },
    { kind: "video", favoritedAt: "2026-05-03", video: a },
    { kind: "chapter", favoritedAt: "2026-05-02", video: b, chapter: { id: "ch", title: "0 opening", titleLatin: null, startS: 4 } as Extract<FavoriteItem, { kind: "chapter" }>["chapter"] },
  ];
  const order = (search: string) => viewFavorites(items, parseFavoritesSearch(search)).map((i) => (i.kind === "video" ? i.video.id : i.chapter.id));
  test("each sort; a Chapter uses its Video's values and its own title", () => {
    expect(order("")).toEqual(["a", "ch", "c"]);
    expect(order("?sort=added")).toEqual(["ch", "c", "a"]);
    expect(order("?sort=title")).toEqual(["ch", "a", "c"]);
    expect(order("?sort=duration")).toEqual(["ch", "c", "a"]);
    expect(order("?sort=played")).toEqual(["ch", "a", "c"]);
    expect(order("?sort=starred")).toEqual(["a", "ch", "c"]);
    expect(order("?sort=starred&dir=asc")).toEqual(["c", "ch", "a"]);
  });
  test("held sort keys order the list; unwatched ties newest added first", () => {
    const held = viewFavorites(items, parseFavoritesSearch(""), () => ({ viewCount: 0, lastPlayedAt: null }));
    expect(held.map((i) => i.video.id)).toEqual(["b", "c", "a"]);
  });
});

describe("Artists order", () => {
  const artist = (id: string, videoCount: number): ArtistDto => ({ id, name: id, nameLatin: null, local: false, proposed: false, videoCount, posterVideoId: null });
  const by = (...ids: string[]) => ids.map((id) => ({ id })) as VideoDto["artists"];
  const videos = [
    video("1", { artists: by("x", "y"), viewCount: 2, durationS: 10, addedAt: "2026-01-01", lastPlayedAt: "2026-02-01" }),
    video("2", { artists: by("x"), viewCount: 3, durationS: 15, addedAt: "2026-02-01", lastPlayedAt: "2026-01-01" }),
    video("3", { artists: by("y"), viewCount: 1, durationS: 100, addedAt: "2026-03-01", lastPlayedAt: "2026-04-01" }),
  ];
  const artists = [artist("w", 0), artist("y", 2), artist("x", 2), artist("z", 3)];
  const order = (search: string) => viewArtists(artists, parseArtistsSearch(search), videos).map((a) => a.id);
  test("totals: views and duration summed, newest added and last played", () => {
    expect(artistTotals(videos).get("x")).toEqual({ views: 5, addedAt: "2026-02-01", durationS: 25, lastPlayedAt: "2026-02-01" });
  });
  test("each sort; Artists with nothing to add up go last, by name", () => {
    expect(order("")).toEqual(["x", "y", "w", "z"]);
    expect(order("?sort=added")).toEqual(["y", "x", "w", "z"]);
    expect(order("?sort=duration")).toEqual(["y", "x", "w", "z"]);
    expect(order("?sort=played")).toEqual(["y", "x", "w", "z"]);
    expect(order("?sort=videos")).toEqual(["z", "x", "y", "w"]);
    expect(order("?sort=name")).toEqual(["w", "x", "y", "z"]);
  });
});
