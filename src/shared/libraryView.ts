// Library grid filter/sort state and its URL form (spec 5.2). Pure.
//   /?type=song,concert&available=1&fav=1&artist=Radik_Tyulush&song=<songId>&sort=title&dir=asc   (default sort: views, most watched first)
//   `artist` repeats: a Video must have every one.
import { foldQuery } from "./fold";
import { artistFromSlug, artistToSlug, TYPES, type VideoType } from "./filters";
import type { VideoDto } from "./types";

export const SORTS = ["views", "added", "title", "duration", "played"] as const;
export type SortKey = (typeof SORTS)[number];

export interface LibraryState {
  types: VideoType[];
  availableOnly: boolean;
  fav: boolean;
  /** Artist names as written (not the address's underscore form). */
  artists: string[];
  /** Song id: only the Videos performing it (the Library fetches that list; filterVideos does not see it). */
  song: string | null;
  sort: SortKey;
  dir: "asc" | "desc";
}

/** Natural direction of each sort: title A-Z, everything else biggest / newest first. */
export const defaultDir = (s: SortKey): "asc" | "desc" => (s === "title" ? "asc" : "desc");

export const defaultLibraryState = (): LibraryState => ({
  types: [], availableOnly: false, fav: false, artists: [], song: null, sort: "views", dir: "desc",
});

export function parseLibrarySearch(search: string): LibraryState {
  const p = new URLSearchParams(search);
  const st = defaultLibraryState();
  st.types = (p.get("type") ?? "").split(",").filter((t): t is VideoType => (TYPES as readonly string[]).includes(t));
  st.availableOnly = p.get("available") === "1";
  st.fav = p.get("fav") === "1";
  st.artists = p.getAll("artist").filter(Boolean).map(artistFromSlug);
  st.song = p.get("song") || null;
  const sort = p.get("sort");
  if (sort && (SORTS as readonly string[]).includes(sort)) st.sort = sort as SortKey;
  st.dir = defaultDir(st.sort);
  const dir = p.get("dir");
  if (dir === "asc" || dir === "desc") st.dir = dir;
  return st;
}

/** Query string (with leading `?`, or empty) holding only the non-default parts. */
export function libraryQuery(st: LibraryState): string {
  const p = new URLSearchParams();
  if (st.types.length) p.set("type", st.types.join(","));
  if (st.availableOnly) p.set("available", "1");
  if (st.fav) p.set("fav", "1");
  for (const a of st.artists) p.append("artist", artistToSlug(a));
  if (st.song) p.set("song", st.song);
  if (st.sort !== "views") p.set("sort", st.sort);
  if (st.dir !== defaultDir(st.sort)) p.set("dir", st.dir);
  const s = p.toString().replace(/%2C/g, ",");
  return s ? `?${s}` : "";
}

const foldedNames = new WeakMap<object, string[]>();
function artistKeys(v: VideoDto): string[] {
  let k = foldedNames.get(v);
  if (!k) {
    k = v.artists.flatMap((a) => [foldQuery(a.name), ...(a.nameLatin ? [foldQuery(a.nameLatin)] : [])]);
    foldedNames.set(v, k);
  }
  return k;
}

/** A folded Artist name against a folded filter. A space in the filter also stands for an underscore, so an address or
 *  typed filter that did not escape one still finds the Artist. */
export const artistKeyMatches = (key: string, want: string) => key === want || key.replace(/_/g, " ") === want;

/** Does the Video have an Artist whose folded name (or Latin name) equals the folded filter? */
export function hasArtistNamed(v: VideoDto, name: string): boolean {
  const want = foldQuery(name);
  return artistKeys(v).some((k) => artistKeyMatches(k, want));
}

export function filterVideos(videos: VideoDto[], st: LibraryState): VideoDto[] {
  return videos.filter(
    (v) =>
      (!st.types.length || st.types.includes(v.type)) &&
      (!st.availableOnly || v.available) &&
      (!st.fav || !!v.favoritedAt) &&
      st.artists.every((a) => hasArtistNamed(v, a)),
  );
}

const cmpStr = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/** The play-driven values a sort reads. A caller can hold them steady while the shown values move (web/sortHold.ts). */
export type SortKeys = Pick<VideoDto, "viewCount" | "lastPlayedAt">;
const liveKeys = (v: VideoDto): SortKeys => v;

/** The fields of a Video (or of a Favorite Chapter standing in for one) that a sort reads. */
export type Sortable = Pick<VideoDto, "id" | "title" | "durationS" | "addedAt" | "createdAt">;

/** The Library's order, ties included: the Favorites page sorts by it too (listView.ts). */
export function compareForSort(sort: SortKey, dir: "asc" | "desc", x: Sortable, y: Sortable, kx: SortKeys, ky: SortKeys): number {
  const sign = dir === "asc" ? 1 : -1;
  const nullsLast = (a: number | string | null, b: number | string | null, cmp: (x: any, y: any) => number) => {
    if (a == null && b == null) return 0;
    if (a == null) return 1; // missing values go last in either direction
    if (b == null) return -1;
    return sign * cmp(a, b);
  };
  const newestFirst = (a: string | null, b: string | null) => (a == null ? 1 : b == null ? -1 : a < b ? 1 : a > b ? -1 : 0);
  let c = 0;
  if (sort === "title") c = sign * cmpStr(x.title, y.title);
  else if (sort === "duration") c = nullsLast(x.durationS, y.durationS, (a, b) => a - b);
  else if (sort === "played") c = nullsLast(kx.lastPlayedAt, ky.lastPlayedAt, (a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // Views (the default): most watched first; the many unwatched Videos keep the date-added order, newest first.
  else if (sort === "views") c = sign * (kx.viewCount - ky.viewCount) || newestFirst(x.addedAt ?? x.createdAt, y.addedAt ?? y.createdAt);
  else c = nullsLast(x.addedAt ?? x.createdAt, y.addedAt ?? y.createdAt, (a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return c || newestFirst(x.createdAt, y.createdAt) || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0);
}

export function sortVideos(videos: VideoDto[], st: LibraryState, keys: (v: VideoDto) => SortKeys = liveKeys): VideoDto[] {
  return [...videos].sort((x, y) => compareForSort(st.sort, st.dir, x, y, keys(x), keys(y)));
}

export const viewVideos = (videos: VideoDto[], st: LibraryState, keys?: (v: VideoDto) => SortKeys) => sortVideos(filterVideos(videos, st), st, keys);
