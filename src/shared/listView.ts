// Filter and sort state of the list screens (Artists, Songs, Favorites) and its URL form, like libraryView.ts for the
// grid. Pure. Every screen has a name filter (`q`), a sort and a direction; the rest is per screen.
//   /artists?q=alash&kind=local&sort=videos
//   /songs?q=saryg&lyrics=1&sort=chapters&dir=asc
//   /favorites?show=chapters&type=song,concert&available=1&sort=title
// The Favorites and Artists pages sort like the Library (views first); the ordering is here too.
import { foldQuery } from "./fold";
import { TYPES, type VideoType } from "./filters";
import { compareForSort, SORTS, type SortKeys } from "./libraryView";
import type { ArtistDto, FavoriteItem, VideoDto } from "./types";

export type Dir = "asc" | "desc";

/** The Library's sorts (`name` for its title), plus the Video count. */
export const ARTIST_SORTS = ["views", "added", "name", "duration", "played", "videos"] as const;
export type ArtistSort = (typeof ARTIST_SORTS)[number];
export const ARTIST_KINDS = ["all", "archive", "local"] as const;
/** Old `kind` values still read from bookmarked URLs: `mirror` was the retired name of `archive`. */
const ARTIST_KIND_ALIASES: Record<string, ArtistKind> = { mirror: "archive" };
export type ArtistKind = (typeof ARTIST_KINDS)[number];
export interface ArtistsState { q: string; kind: ArtistKind; sort: ArtistSort; dir: Dir }

export const SONG_SORTS = ["name", "videos", "chapters", "added"] as const;
export type SongSort = (typeof SONG_SORTS)[number];
export interface SongsState { q: string; lyricsOnly: boolean; sort: SongSort; dir: Dir }

export const FAV_SORTS = [...SORTS, "starred"] as const;
export type FavSort = (typeof FAV_SORTS)[number];
export const FAV_SHOWS = ["both", "videos", "chapters"] as const;
export type FavShow = (typeof FAV_SHOWS)[number];
export interface FavoritesState { q: string; show: FavShow; types: VideoType[]; availableOnly: boolean; sort: FavSort; dir: Dir }

/** Natural direction of a sort: names and titles A-Z, counts and dates biggest / newest first. */
export const naturalDir = (sort: string): Dir => (sort === "name" || sort === "title" ? "asc" : "desc");

const pick = <T extends string>(v: string | null, all: readonly T[], dflt: T): T => (v && (all as readonly string[]).includes(v) ? (v as T) : dflt);

function readCommon<S extends string>(p: URLSearchParams, sorts: readonly S[], dfltSort: S): { q: string; sort: S; dir: Dir } {
  const sort = pick(p.get("sort"), sorts, dfltSort);
  const d = p.get("dir");
  return { q: (p.get("q") ?? "").trim(), sort, dir: d === "asc" || d === "desc" ? d : naturalDir(sort) };
}

function writeCommon(p: URLSearchParams, st: { q: string; sort: string; dir: Dir }, dfltSort: string) {
  if (st.q.trim()) p.set("q", st.q.trim());
  if (st.sort !== dfltSort) p.set("sort", st.sort);
  if (st.dir !== naturalDir(st.sort)) p.set("dir", st.dir);
}

const done = (p: URLSearchParams) => {
  const s = p.toString().replace(/%2C/g, ",");
  return s ? `?${s}` : "";
};

// ---- Artists ----

export const defaultArtistsState = (): ArtistsState => ({ q: "", kind: "all", sort: "views", dir: "desc" });

export function parseArtistsSearch(search: string): ArtistsState {
  const p = new URLSearchParams(search);
  const k = p.get("kind");
  return { ...readCommon(p, ARTIST_SORTS, "views"), kind: pick(k && (ARTIST_KIND_ALIASES[k] ?? k), ARTIST_KINDS, "all") };
}

export function artistsQuery(st: ArtistsState): string {
  const p = new URLSearchParams();
  writeCommon(p, st, "views");
  if (st.kind !== "all") p.set("kind", st.kind);
  return done(p);
}

// ---- Songs ----

export const defaultSongsState = (): SongsState => ({ q: "", lyricsOnly: false, sort: "name", dir: "asc" });

export function parseSongsSearch(search: string): SongsState {
  const p = new URLSearchParams(search);
  return { ...readCommon(p, SONG_SORTS, "name"), lyricsOnly: p.get("lyrics") === "1" };
}

export function songsQuery(st: SongsState): string {
  const p = new URLSearchParams();
  writeCommon(p, st, "name");
  if (st.lyricsOnly) p.set("lyrics", "1");
  return done(p);
}

// ---- Favorites ----

export const defaultFavoritesState = (): FavoritesState => ({ q: "", show: "both", types: [], availableOnly: false, sort: "views", dir: "desc" });

export function parseFavoritesSearch(search: string): FavoritesState {
  const p = new URLSearchParams(search);
  return {
    ...readCommon(p, FAV_SORTS, "views"),
    show: pick(p.get("show"), FAV_SHOWS, "both"),
    types: (p.get("type") ?? "").split(",").filter((t): t is VideoType => (TYPES as readonly string[]).includes(t)),
    availableOnly: p.get("available") === "1",
  };
}

export function favoritesQuery(st: FavoritesState): string {
  const p = new URLSearchParams();
  if (st.show !== "both") p.set("show", st.show);
  if (st.types.length) p.set("type", st.types.join(","));
  if (st.availableOnly) p.set("available", "1");
  writeCommon(p, st, "views");
  return done(p);
}

// ---- matching and ordering ----

/** Does any of the names contain the folded filter text? An empty filter matches everything. */
export function nameMatches(q: string, ...names: (string | null | undefined)[]): boolean {
  const want = foldQuery(q.trim());
  if (!want) return true;
  return names.some((n) => !!n && foldQuery(n).includes(want));
}

export const cmpText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/** Compare two values for a sort, `sign` applied; a missing value goes last in either direction. */
export function cmpNullsLast<T extends number | string>(a: T | null | undefined, b: T | null | undefined, sign: 1 | -1): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "string" && typeof b === "string") return sign * (a < b ? -1 : a > b ? 1 : 0);
  return sign * ((a as number) - (b as number));
}

// ---- the Favorites page ----

const titleOf = (i: FavoriteItem) => (i.kind === "video" ? i.video.title : i.chapter.title);
const latinOf = (i: FavoriteItem) => (i.kind === "video" ? i.video.titleLatin : i.chapter.titleLatin);

/** Filter and order the Favorites. A Chapter sorts by its Video's values and its own title. */
export function viewFavorites(items: FavoriteItem[], st: FavoritesState, keys: (v: VideoDto) => SortKeys = (v) => v): FavoriteItem[] {
  const sign = st.dir === "asc" ? 1 : -1;
  const rows = items
    .filter(
      (i) =>
        (st.show === "both" || (st.show === "videos" ? i.kind === "video" : i.kind === "chapter")) &&
        (!st.types.length || st.types.includes(i.video.type)) &&
        (!st.availableOnly || i.video.available) &&
        nameMatches(st.q, titleOf(i), latinOf(i), i.kind === "chapter" ? i.video.title : null, i.kind === "chapter" ? i.video.titleLatin : null),
    )
    .map((item) => {
      const { id, durationS, addedAt, createdAt } = item.video;
      return { item, values: { id, durationS, addedAt, createdAt, title: titleOf(item) }, keys: keys(item.video) };
    });
  rows.sort((x, y) => {
    const c =
      st.sort === "starred"
        ? cmpNullsLast(x.item.favoritedAt, y.item.favoritedAt, sign)
        : compareForSort(st.sort, st.dir, x.values, y.values, x.keys, y.keys);
    // two Chapters of one Video can tie on everything but when they were starred
    return c || cmpNullsLast(x.item.favoritedAt, y.item.favoritedAt, -1);
  });
  return rows.map((r) => r.item);
}

// ---- the Artists page ----

export interface ArtistTotals {
  views: number;
  /** The newest Video's date added. */
  addedAt: string | null;
  /** All the Videos together; null when none has a known duration. */
  durationS: number | null;
  lastPlayedAt: string | null;
}

const noTotals: ArtistTotals = { views: 0, addedAt: null, durationS: null, lastPlayedAt: null };
const later = (a: string | null, b: string | null) => (a == null || (b != null && b > a) ? b : a);

/** What each Artist's Videos add up to, by Artist id. */
export function artistTotals(videos: VideoDto[], keys: (v: VideoDto) => SortKeys = (v) => v): Map<string, ArtistTotals> {
  const out = new Map<string, ArtistTotals>();
  for (const v of videos) {
    const k = keys(v);
    for (const { id } of v.artists) {
      let t = out.get(id);
      if (!t) out.set(id, (t = { ...noTotals }));
      t.views += k.viewCount;
      t.addedAt = later(t.addedAt, v.addedAt ?? v.createdAt);
      if (v.durationS != null) t.durationS = (t.durationS ?? 0) + v.durationS;
      t.lastPlayedAt = later(t.lastPlayedAt, k.lastPlayedAt);
    }
  }
  return out;
}

/** Filter and order the Artists. Ties: by name, and on views the newest Video first, as in the Library. */
export function viewArtists(artists: ArtistDto[], st: ArtistsState, videos: VideoDto[] | null, keys?: (v: VideoDto) => SortKeys): ArtistDto[] {
  const totals = artistTotals(videos ?? [], keys);
  const of = (a: ArtistDto) => totals.get(a.id) ?? noTotals;
  const sign = st.dir === "asc" ? 1 : -1;
  const out = artists.filter((a) => (st.kind === "all" || (st.kind === "local") === a.local) && nameMatches(st.q, a.name, a.nameLatin));
  out.sort((x, y) => {
    let c = 0;
    if (st.sort === "views") c = sign * (of(x).views - of(y).views) || cmpNullsLast(of(x).addedAt, of(y).addedAt, -1);
    else if (st.sort === "added") c = cmpNullsLast(of(x).addedAt, of(y).addedAt, sign);
    else if (st.sort === "duration") c = cmpNullsLast(of(x).durationS, of(y).durationS, sign);
    else if (st.sort === "played") c = cmpNullsLast(of(x).lastPlayedAt, of(y).lastPlayedAt, sign);
    else if (st.sort === "videos") c = sign * (x.videoCount - y.videoCount);
    else c = sign * cmpText(x.name, y.name);
    return c || cmpText(x.name, y.name);
  });
  return out;
}
