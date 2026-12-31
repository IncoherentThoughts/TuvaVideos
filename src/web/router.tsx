// Hand-rolled history routing (spec 9): `/`, `/play/:videoId[?t=]`, `/favorites`, `/artists`, `/songs`, `/edits`, `/search?q=`,
// `/lyrics/:songId`. Filters and sort live in the query string. No router library. The paths live in shared/routes.ts,
// which the server's shell list reads too.
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { LYRICS_PATH, normalPath, PAGE_PATHS, PLAY_PATH } from "../shared/routes";
import { scrollKeeper } from "./scrollKeep";

export { PLAY_PATH };

export interface Loc {
  path: string;
  search: string;
  /** The Playlist Entry (index into `entries`) the history entry was made for (spec 4.8). */
  entry?: number;
}

const EVT = "tuva:navigate";
const heldEntry = (): number | undefined => {
  const n = (history.state as { plEntry?: unknown } | null)?.plEntry;
  return typeof n === "number" ? n : undefined;
};
const read = (): Loc => ({ path: location.pathname, search: location.search, entry: heldEntry() });

/** Keep the Playlist Entry on screen with the current history entry, so Back, Forward and a reload return to it. */
export function keepEntry(entry: number) {
  history.replaceState({ ...(history.state as object | null), plEntry: entry }, "");
}

/** `entry`: the Playlist Entry the address is for; another Entry at the same address is its own history entry. */
export function navigate(to: string, opts: { replace?: boolean; entry?: number } = {}) {
  const same = to === location.pathname + location.search;
  if (same && (opts.entry === undefined || opts.entry === heldEntry())) return;
  scrollKeeper.leave();
  // a replace stays on the same screen (a drawer closing), so it stays on the same Entry
  const entry = opts.entry ?? (opts.replace ? heldEntry() : undefined);
  const state = entry === undefined ? null : { plEntry: entry };
  if (opts.replace) history.replaceState(state, "", to);
  else history.pushState(state, "", to);
  window.dispatchEvent(new Event(EVT));
  if (!opts.replace) window.scrollTo(0, 0);
}

export function useLocation(): Loc {
  const [loc, setLoc] = useState<Loc>(read);
  useEffect(() => {
    const on = () => setLoc(read());
    window.addEventListener("popstate", on);
    window.addEventListener(EVT, on);
    // a navigation before this effect ran (the screen leaving a deleted Video on a full load) was not heard
    setLoc((was) => {
      const now = read();
      return now.path === was.path && now.search === was.search && now.entry === was.entry ? was : now;
    });
    return () => {
      window.removeEventListener("popstate", on);
      window.removeEventListener(EVT, on);
    };
  }, []);
  return loc;
}

export type Route =
  | { name: "library" }
  | { name: "play"; videoId: string; t: number | null; lyrics: string | null; lyricsVersion: string | null; entry?: number }
  | { name: "lyrics"; songId: string }
  | { name: "favorites" }
  | { name: "artists" }
  | { name: "songs" }
  | { name: "edits" }
  | { name: "search"; q: string; sort: "rank" | "views" }
  | { name: "notfound" };

export function matchRoute(loc: Loc): Route {
  const p = normalPath(loc.path);
  if (p === PAGE_PATHS.library) return { name: "library" };
  if (p === PAGE_PATHS.favorites) return { name: "favorites" };
  if (p === PAGE_PATHS.artists) return { name: "artists" };
  if (p === PAGE_PATHS.songs) return { name: "songs" };
  if (p === PAGE_PATHS.edits) return { name: "edits" };
  if (p === PAGE_PATHS.search) {
    const sp = new URLSearchParams(loc.search);
    return { name: "search", q: sp.get("q") ?? "", sort: sp.get("sort") === "views" ? "views" : "rank" };
  }
  const m = p.match(PLAY_PATH);
  if (m) {
    const q = new URLSearchParams(loc.search);
    const t = q.get("t");
    const n = t == null ? NaN : Number(t);
    return { name: "play", videoId: m[1]!, t: Number.isFinite(n) && n >= 0 ? n : null, lyrics: q.get("lyrics") || null, lyricsVersion: q.get("lv") || null, entry: loc.entry };
  }
  const l = p.match(LYRICS_PATH);
  if (l) return { name: "lyrics", songId: l[1]! };
  return { name: "notfound" };
}

export const playHref = (videoId: string, t?: number | null, lyrics?: { songId: string; versionId?: string | null } | null) => {
  const q: string[] = [];
  if (t != null && t > 0) q.push(`t=${+t.toFixed(2)}`);
  if (lyrics) q.push(`lyrics=${lyrics.songId}`, ...(lyrics.versionId ? [`lv=${lyrics.versionId}`] : []));
  return `/play/${videoId}${q.length ? `?${q.join("&")}` : ""}`;
};

/** An anchor that navigates in-page on a plain left click and stays a real link otherwise. */
export function Link(props: { href: string; class?: string; children?: ComponentChildren; [k: string]: unknown }) {
  const { href, children, ...rest } = props;
  return (
    <a
      {...(rest as object)}
      href={href}
      onClick={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

/** The search results page for a query (spec 6.2). */
export const searchHref = (q: string, sort: "rank" | "views" = "rank") => `/search?q=${encodeURIComponent(q)}${sort === "views" ? "&sort=views" : ""}`;
