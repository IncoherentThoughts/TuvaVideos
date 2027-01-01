import { useEffect, useMemo, useState } from "preact/hooks";
import { TYPES } from "../shared/filters";
import { FAV_SHOWS, FAV_SORTS, favoritesQuery, naturalDir, parseFavoritesSearch, viewFavorites, type FavSort, type FavoritesState } from "../shared/listView";
import type { FavoriteItem } from "../shared/types";
import { NameFilter, SortControls } from "./ListControls";
import { ChapterCard } from "./ChapterCard";
import { api, useStore } from "./data";
import { Card } from "./Library";
import { favoriteEntries, favoriteStartS, type FavoriteRow } from "../shared/playlistStart";
import { savePlayingFrom } from "./playingFrom";
import { sortKeysOf } from "./sortHold";
import { startShuffle } from "./playlist";
import { navigate, playHref } from "./router";
import { useRestoreScroll } from "./scrollKeep";
import { showOnThisMachineChip } from "../shared/presence";
import { useWindowed } from "./windowed";

const SORT_LABEL: Record<FavSort, string> = { views: "Views", added: "Date added", title: "Title", duration: "Duration", played: "Last played", starred: "Date starred" };
const SHOW_LABEL = { both: "Videos and Chapters", videos: "Videos", chapters: "Chapters" } as const;

export function Favorites({ search }: { search: string }) {
  const { favVersion, videos } = useStore();
  const [items, setItems] = useState<FavoriteItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const st = useMemo(() => parseFavoritesSearch(search), [search]);

  useEffect(() => {
    let alive = true;
    api.favorites().then((r) => alive && setItems(r)).catch((e) => alive && setErr(String(e.message ?? e)));
    return () => {
      alive = false;
    };
  }, [favVersion]);
  useRestoreScroll(items !== null);

  const go = (patch: Partial<FavoritesState>) => navigate(`/favorites${favoritesQuery({ ...st, ...patch })}`, { replace: true });
  const toggleType = (t: (typeof TYPES)[number]) => go({ types: st.types.includes(t) ? st.types.filter((x) => x !== t) : [...st.types, t] });
  // The store's copy of a Video is the live one (views, downloads, edits); the fetched list says what is starred.
  const live = useMemo(() => {
    if (!items || !videos) return items ?? [];
    const byId = new Map(videos.map((v) => [v.id, v]));
    return items.map((i) => ({ ...i, video: byId.get(i.video.id) ?? i.video }));
  }, [items, videos]);
  const shown = useMemo(() => viewFavorites(live, st, sortKeysOf), [live, st]);
  // Only a window of the grid is in the DOM, as in the Library; `shown` stays the whole list for the count and Playing from.
  const { limit, sentinel } = useWindowed(search, shown.length);
  const snapshot = () => savePlayingFrom("favorites", shown.map((i) => i.video.id));
  // "shuffle favorites" (spec 4.8): every row as shown; a Chapter row is a Chapter Entry that opens at its Chapter's start.
  const shuffleFavorites = () => {
    const rows: FavoriteRow[] = shown.map((i) => (i.kind === "video" ? { kind: "video", videoId: i.video.id } : { kind: "chapter", videoId: i.video.id, chapterId: i.chapter.id, startS: i.chapter.startS }));
    snapshot();
    const first = startShuffle(favoriteEntries(rows), "favorites");
    if (first) navigate(playHref(first.videoId, favoriteStartS(rows, first)));
  };

  return (
    <div class="page">
      <div class="controls" role="toolbar" aria-label="Favorite filters">
        <span class="cgroup" role="group">
          {FAV_SHOWS.map((s) => (
            <button key={s} class={`chip${st.show === s ? " on" : ""}`} aria-pressed={st.show === s} onClick={() => go({ show: s })}>
              {SHOW_LABEL[s]}
            </button>
          ))}
        </span>
        <span class="sep" />
        <span class="cgroup" role="group">
          {TYPES.map((t) => (
            <button key={t} class={`chip${st.types.includes(t) ? " on" : ""}`} aria-pressed={st.types.includes(t)} onClick={() => toggleType(t)}>
              {t}
            </button>
          ))}
        </span>
        <span class="sep" />
        {showOnThisMachineChip(items?.map((i) => i.video), st.availableOnly) && (
          <button class={`chip${st.availableOnly ? " on" : ""}`} aria-pressed={st.availableOnly} title="Only Favorites with a Copy that plays now" onClick={() => go({ availableOnly: !st.availableOnly })}>
            On this machine
          </button>
        )}
        <NameFilter value={st.q} onChange={(q) => go({ q })} placeholder="Filter by title" label="Filter Favorites by title" />
        <span class="sep" />
        <SortControls sorts={FAV_SORTS} labels={SORT_LABEL} sort={st.sort} dir={st.dir} onSort={(sort) => go({ sort, dir: naturalDir(sort) })} onDir={(dir) => go({ dir })} />
        <span class="cend">
          <span class="count">{items ? `${shown.length} of ${items.length} Favorite${items.length === 1 ? "" : "s"}` : "loading…"}</span>
          <button class="chip shuffle" disabled={shown.length === 0} title="Play the Favorites shown, in a random order" onClick={shuffleFavorites}>
            shuffle favorites
          </button>
        </span>
      </div>
      {err && <div class="empty-state">Could not load Favorites: {err}</div>}
      {items && items.length === 0 && <div class="empty-state">Nothing starred yet. Press <kbd>f</kbd> on a Video in the Library to add one.</div>}
      {items && items.length > 0 && shown.length === 0 && (
        <div class="empty-state">
          No Favorites match these filters.{" "}
          <button class="linkbtn" onClick={() => navigate("/favorites", { replace: true })}>Clear them</button>
        </div>
      )}
      {/* `favwall`: the right-click menu offers Delete on the Library's grid, not here (VideoMenu.tsx). */}
      <div class="wall favwall">
        {shown.slice(0, limit).map((i) =>
          i.kind === "video" ? <Card key={`v${i.video.id}`} v={i.video} onOpen={snapshot} /> : <ChapterCard key={`c${i.chapter.id}`} video={i.video} chapter={i.chapter} onOpen={snapshot} />,
        )}
      </div>
      <div ref={sentinel} class="wall-more" aria-hidden="true" />
    </div>
  );
}
