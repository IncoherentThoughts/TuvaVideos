import type { ComponentChildren } from "preact";
import { SortArrow } from "./ListControls";
import { useEffect, useMemo, useState } from "preact/hooks";
import { TYPES } from "../shared/filters";
import {
  SORTS, defaultDir, libraryQuery, parseLibrarySearch, viewVideos, type LibraryState, type SortKey,
} from "../shared/libraryView";
import type { SongDto, VideoDto } from "../shared/types";
import { api, useStore } from "./data";
import { emptyGridText } from "./emptyTexts";
import { sortKeysOf } from "./sortHold";
import { libraryFiltered, libraryStart } from "../shared/playlistStart";
import { savePlayingFrom } from "./playingFrom";
import { startShuffle } from "./playlist";
import { Link, navigate, playHref } from "./router";
import { AvailabilityIcon, FavoriteBadge, HomeMark, NotHereMark, Poster, SpecTags, Tags, UnsharedMark, CloseIcon, StarIcon } from "./ui";
import { isNotHere, isOnHome, sharingMark, showOnThisMachineChip } from "../shared/presence";
import { useWindowed } from "./windowed";
import { useRestoreScroll } from "./scrollKeep";
import { CardDownload } from "./cardDownload";
import { hasSourceId } from "./cardDownloadState";
import { SendToTvButton } from "./sendToTv";
import { FirstLaunchPanel, NoRootBar, useOnboarding } from "./Onboarding";
import { openSignIn } from "./Account";
import { useSession } from "./session";
import { useUnseenShelved } from "./History";
import { hasUnseenShelved } from "../shared/editHistory";

const SORT_LABEL: Record<SortKey, string> = { added: "Date added", title: "Title", duration: "Duration", played: "Last played", views: "Views" };

export function Card({ v, onOpen, titleHtml, why, startS }: { v: VideoDto; onOpen: () => void; /** Title with <mark>s (search results); plain title otherwise. */ titleHtml?: string; /** Why the search matched: lines under the title. */ why?: ComponentChildren; /** Open the Video at this time (a search that matched a Chapter) instead of its Resume position. */ startS?: number | null }) {
  // §7.1: Not on this machine is the greyed poster plus one corner mark; title and tags stay, "n copies" and the
  // availability icon go. The click-through is the ordinary card link (Now playing explains).
  const notHere = isNotHere(v);
  // home-server-spec §5.2: On the Home Server is a lit card with the server mark in the same corner
  const onHome = isOnHome(v);
  // #158: with the grant, the Unshared exceptions carry one corner mark (opposite §7.1's); Shared cards stay plain.
  const unshared = sharingMark(v, !!useSession().record?.grantLevel) === "unshared";
  // #159: Shelved edits not looked at yet: a small dot before the title (the corners are §7.1's and #158's).
  const shelfNew = hasUnseenShelved(useUnseenShelved(), v.id);
  return (
    <Link href={playHref(v.id, startS)} class={`card${notHere ? " nothere" : ""}${onHome ? " onhome" : ""}${unshared ? " unshared" : ""}`} data-item="" data-id={v.id} data-fav-kind="video" onClickCapture={(e: MouseEvent) => !(e.target as Element).closest?.(".cdl, .tvb") && onOpen()}>
      <Poster video={v} dur />
      {/* downloader-spec §8: a downloadable Video's corner is the download button and its states; hash-only keeps the mark. */}
      {notHere && (hasSourceId(v) ? <CardDownload video={v} /> : <NotHereMark />)}
      {onHome && <HomeMark server={v.home?.server} />}
      {onHome && <CardDownload video={v} />}
      {unshared && <UnsharedMark />}
      <div class="card-tv">
        <SendToTvButton video={v} class="tvb" at={() => startS ?? null} />
      </div>
      <div class="ttl">
        {shelfNew && <span class="shelf-dot" title="Shelved edits you have not looked at (History tab on the Video)" />}
        {v.favoritedAt && <FavoriteBadge />}
        {titleHtml != null ? <span dangerouslySetInnerHTML={{ __html: titleHtml }} /> : v.title}
      </div>
      {why}
      <Tags video={v} />
      {!notHere && <SpecTags video={v} />}
      {((!notHere && !onHome && v.availability !== "local") || v.chapterCount > 0 || v.viewCount > 0) && (
        <div class="meta">
          {/* Nearly every Copy is local, so only the exceptions (external, unavailable) get an icon here; Now playing always shows it. */}
          {!notHere && !onHome && v.availability !== "local" && <AvailabilityIcon availability={v.availability} />}
          {v.chapterCount > 0 && <span>{v.chapterCount} ch</span>}
          {v.viewCount > 0 && <span>{v.viewCount} {v.viewCount === 1 ? "view" : "views"}</span>}
        </div>
      )}
    </Link>
  );
}

export function Library({ search }: { search: string }) {
  const { videos } = useStore();
  const fetched = useOnboarding();
  const session = useSession();
  // The server's onboarding answer was read at load; a sign-in in this tab with the grant turns the panel into the
  // bar (rootSetup.ts onboardingFor), and any record hides the panel's Sign in card.
  const onboarding = fetched && fetched.show === "panel" && session.record?.grantLevel ? { ...fetched, show: "bar" as const } : fetched;
  const st =useMemo(() => parseLibrarySearch(search), [search]);
  // `?song=`: the Videos performing that Song (its Song pointer, or a Chapter), from the Song's own record.
  const [song, setSong] = useState<SongDto | null | undefined>(undefined);
  useEffect(() => {
    if (!st.song) return void setSong(undefined);
    let alive = true;
    setSong(undefined);
    api.song(st.song, { fresh: true }).then((s) => alive && setSong(s)).catch(() => alive && setSong(null));
    return () => {
      alive = false;
    };
  }, [st.song]);
  const songVideos = useMemo(() => (song ? new Map(song.videos.map((x) => [x.id, x])) : null), [song]);
  const shown = useMemo(() => {
    if (!videos) return [];
    const all = viewVideos(videos, st, sortKeysOf);
    if (!st.song) return all;
    return songVideos ? all.filter((v) => songVideos.has(v.id)) : [];
  }, [videos, st, songVideos]);
  // Only a window of the grid is in the DOM (see windowed.ts); `shown` stays the whole list for the count and Playing from.
  const { limit, sentinel } = useWindowed(search, shown.length);
  useRestoreScroll(videos !== null && (!st.song || song === null || song?.id === st.song));

  const go = (patch: Partial<LibraryState>) => navigate(`/${libraryQuery({ ...st, ...patch })}`, { replace: true });
  const toggleType = (t: (typeof TYPES)[number]) => go({ types: st.types.includes(t) ? st.types.filter((x) => x !== t) : [...st.types, t] });
  // "shuffle random" (spec 4.8): the grid as shown; the whole library is the "library-all" source.
  const shuffleRandom = () => {
    const ids = shown.map((v) => v.id);
    const { entries, source } = libraryStart(ids, libraryFiltered(st));
    savePlayingFrom("library", ids);
    const first = startShuffle(entries, source);
    if (first) navigate(playHref(first.videoId, null));
  };

  return (
    <div class="page">
      <div class="controls" role="toolbar" aria-label="Library filters">
        <span class="cgroup" role="group">
          {TYPES.map((t) => (
            <button key={t} class={`chip${st.types.includes(t) ? " on" : ""}`} aria-pressed={st.types.includes(t)} onClick={() => toggleType(t)}>
              {t}
            </button>
          ))}
        </span>
        <span class="sep" />
        {showOnThisMachineChip(videos, st.availableOnly) && (
          <button class={`chip${st.availableOnly ? " on" : ""}`} aria-pressed={st.availableOnly} title="Only Videos with a Copy that plays now (#available)" onClick={() => go({ availableOnly: !st.availableOnly })}>
            On this machine
          </button>
        )}
        <button class={`chip${st.fav ? " on" : ""}`} aria-pressed={st.fav} onClick={() => go({ fav: !st.fav })}>
          <StarIcon /> Favorites
        </button>
        {st.artists.map((a) => (
          <span class="chip on artist" key={a}>
            Artist: {a}
            <button aria-label="Clear the Artist filter" onClick={() => go({ artists: st.artists.filter((x) => x !== a) })}>
              <CloseIcon />
            </button>
          </span>
        ))}
        {st.song && (
          <span class="chip on song">
            Song: {song ? song.name : song === null ? "unknown song" : "…"}
            {song?.proposed && <> · proposed</>}
            <button aria-label="Clear the Song filter" onClick={() => go({ song: null })}>
              <CloseIcon />
            </button>
          </span>
        )}
        <span class="sep" />
        <span class="cgroup sortgrp">
        <select
          class="chip"
          aria-label="Sort"
          value={st.sort}
          onChange={(e) => {
            const sort = (e.target as HTMLSelectElement).value as SortKey;
            go({ sort, dir: defaultDir(sort) });
          }}
        >
          {SORTS.map((s) => (
            <option key={s} value={s}>
              {SORT_LABEL[s]}
            </option>
          ))}
        </select>
        <button class="chip dir" title="Reverse the order" aria-label={`Sorted ${st.dir === "asc" ? "ascending" : "descending"}; reverse`} onClick={() => go({ dir: st.dir === "asc" ? "desc" : "asc" })}>
          <SortArrow dir={st.dir} />
        </button>
        </span>
        <span class="cend">
          <span class="count">{videos ? `${shown.length} of ${videos.length}` : "loading…"}</span>
          <button class="chip shuffle" disabled={shown.length === 0} title="Play the Videos shown, in a random order" onClick={shuffleRandom}>
            shuffle random
          </button>
        </span>
      </div>
      {onboarding?.show === "bar" && <NoRootBar />}
      {onboarding?.show === "panel" && <FirstLaunchPanel signIn={session.record ? undefined : openSignIn} />}
      {videos && videos.length === 0 && onboarding && onboarding.show !== "none" ? null :videos && shown.length === 0 ? (
        <div class="empty-state">
          {emptyGridText(videos.length, onboarding?.rootCount ?? 0)}{" "}
          {videos.length > 0 && (
            <Link href="/" class="muted" style={{ textDecoration: "underline" }}>
              Clear them
            </Link>
          )}
        </div>
      ) : (
        <>
          <div class="wall">
            {shown.slice(0, limit).map((v) => (
              // A Video performing the Song only in a Chapter opens at that Chapter.
              <Card key={v.id} v={v} startS={songVideos?.get(v.id)?.pointed ? null : songVideos?.get(v.id)?.startS} onOpen={() => savePlayingFrom("library", shown.map((x) => x.id))} />
            ))}
          </div>
          <div ref={sentinel} class="wall-more" aria-hidden="true" />
        </>
      )}
    </div>
  );
}
