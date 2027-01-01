// /play/:videoId[?t=] — the Now playing screen (spec 5.3): the Player on top, the title row, then availability icon,
// favorite badge, Type and Artist tags (edited inline, HeaderEdit.tsx), with the Chapter strip area reserved below
// (ticket #26) and the Lyrics drawer on the right (Lyrics.tsx, spec 5.4).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { chapterAt, lyricsTarget } from "../shared/lyrics/target";
import { positionIn, resolvePlayingFrom, SOURCE_LABEL, stepFrom } from "../shared/playingFrom";
import type { ChapterDto, VideoDto } from "../shared/types";
import { Player, type PlayerCtl } from "./Player";
import { ChapterStrip, catchTyping } from "./Chapters";
import { api, apiError, loadVideos, removeVideo, replaceVideo, setLastPlayed, toggleFavorite, useStore } from "./data";
import { loadPlayingFrom, onPlayingFromChange, savePlayingFrom } from "./playingFrom";
import { current, followAddress, jumpTo, playableIn, widenToVideo, cycleRepeat, type Playlist } from "../shared/playlist";
import { entryRange, libraryPlaylist, nextEntry, nextLabel, playlistFor, prevEntry, prevLabel, repeatLabel, settleOpening, shuffleLabel, shuffleStartLabel, toggleShuffle, type Move } from "../shared/playlistPlayer";
import { endPlaylist, loadPlaylist, onPlaylistChange, playlistStarts, startPlaylist, updatePlaylist } from "./playlist";
import { endedShows, markEnded, showPlayedFor, toggleShowPlayed, type EndedMark, type ShowPlayed } from "../shared/playlistPanel";
import { PlaylistPanel } from "./PlaylistPanel";
import { keepEntry, navigate, playHref } from "./router";
import { AcceptAll, HeaderFields, HeaderTitle } from "./HeaderEdit";
import { LyricsReader } from "./Lyrics";
import { RelocateButton } from "./Relocate";
import { SendToTvButton } from "./sendToTv";
import { FavoriteBadge, UnsharedMark, WhereIcon, fmtDuration, CloseIcon } from "./ui";
import { AudioPanel } from "./AudioPanel";
import { DeleteVideoDialog } from "./DeleteVideo";
import { RELOADED_EVENT, writeLink } from "./writeLink";
import { EDIT_DISABLED_NOTICE, editGate } from "./chipView";
import { useSession } from "./session";
import { NotHerePanel } from "./NotHere";
import { isNotHere, sharingMark } from "../shared/presence";
import { DEFAULT_AUDIO, isDefaultAudio, type AudioPreset, type AudioState } from "../shared/audio";

const POLL_MS = 3000;

// The Playlist panel outlives this screen (Play unmounts between Videos of a list page): a new Playlist start opens it
// once, and it stays as the user left it until the Playlist ends. Not persisted across a reload.
let panelWanted = false;
let panelSeenStart = 0;

interface PlayProps {
  videoId: string;
  t: number | null;
  lyrics: string | null;
  lyricsVersion: string | null;
  /** The Playlist Entry this history entry was made for (router.tsx). */
  entry?: number;
}

// Videos a Playlist names that the loaded library lacks: it is read once more for them, in case they are only newer.
const rechecked = new Set<string>();

/** The server has no such Video (`get` throws `<url>: <status>`); a failed request is not that. */
const isGone = (e: unknown) => /: 404$/.test(String((e as Error)?.message));

/** The screen's choices that follow the user from Video to Video: which drawer is open, the Playlist panel. */
interface Screen {
  drawer: boolean;
  setDrawer(on: boolean): void;
  focusDrawer: boolean;
  setFocusDrawer(on: boolean): void;
  audioOpen: boolean;
  setAudioOpen(on: boolean | ((on: boolean) => boolean)): void;
  stateOpen: boolean;
  setStateOpen(on: boolean | ((on: boolean) => boolean)): void;
  plOpen: boolean;
  setPlOpen(on: boolean): void;
  ended: EndedMark | null;
  setEnded(m: EndedMark | null): void;
  shownPlayed: ShowPlayed;
  setShownPlayed(f: (s: ShowPlayed) => ShowPlayed): void;
}

/**
 * Now playing. Everything that belongs to one Video (the Video itself, its Chapters, Audio settings, an open Delete
 * dialog, a lyrics draft, requests in flight) lives in `NowPlaying`, keyed on the Video id: moving to another Video
 * (`<` `>`, `r`, a Playlist Entry ending) starts it afresh, and a late answer for the previous Video lands on an
 * unmounted component instead of the new one (WEB-1, WEB-3, WEB-4, WEB-5). Only the screen-level choices stay here.
 */
export function Play(props: PlayProps) {
  const { lyrics, lyricsVersion } = props;
  // The drawer: closed by default; opened by its button or by choosing a Song in the search box (`?lyrics=<song>`).
  const [drawer, setDrawer] = useState(!!lyrics);
  const [focusDrawer, setFocusDrawer] = useState(!!lyrics);
  const seenParam = useRef(lyrics);
  useEffect(() => {
    if (lyrics && (lyrics !== seenParam.current || !drawer)) (setDrawer(true), setFocusDrawer(true));
    seenParam.current = lyrics;
  }, [lyrics, lyricsVersion]);
  // The Audio panel (`a`, spec 4.7) and the State panel (`i`) share the drawer slot with the lyrics.
  const [audioOpen, setAudioOpen] = useState(false);
  const [stateOpen, setStateOpen] = useState(false);
  useEffect(() => { if (drawer) setAudioOpen(false); }, [drawer]);

  // ---- the Playlist panel (spec 4.8) ----
  const [plOpen, setPlOpenState] = useState(() => {
    // mounting after a list page's shuffle started a Playlist: the panel opens
    if (playlistStarts() !== panelSeenStart) (panelSeenStart = playlistStarts(), (panelWanted = true));
    return panelWanted && !!loadPlaylist();
  });
  const setPlOpen = (on: boolean) => (panelWanted = on, setPlOpenState(on));
  useEffect(
    () =>
      onPlaylistChange(() => {
        if (!loadPlaylist()) setPlOpen(false); // the Playlist ended
        else if (playlistStarts() !== panelSeenStart) (panelSeenStart = playlistStarts(), setPlOpen(true)); // a new one started
      }),
    [],
  );
  const [ended, setEnded] = useState<EndedMark | null>(null); // the Player reached the end with Repeat off
  const [shownPlayed, setShownPlayed] = useState<ShowPlayed>({ gen: 0, on: false });

  const screen: Screen = { drawer, setDrawer, focusDrawer, setFocusDrawer, audioOpen, setAudioOpen, stateOpen, setStateOpen, plOpen, setPlOpen, ended, setEnded, shownPlayed, setShownPlayed };
  // Fullscreen (`f`) is this element, not the Player: it stays while the Video under it is replaced, and a page can't
  // enter fullscreen again without a gesture. With no Player in it (loading, no such Video) `f` is handled here.
  const fsHost = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "f" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.fullscreenElement === fsHost.current && !fsHost.current?.querySelector("[data-player]")) void document.exitFullscreen();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div ref={fsHost} data-fs-host="">
      <NowPlaying key={props.videoId} {...props} screen={screen} />
    </div>
  );
}

function NowPlaying({ videoId, t, lyrics, lyricsVersion, entry: addressEntry, screen }: PlayProps & { screen: Screen }) {
  const { drawer, setDrawer, focusDrawer, setFocusDrawer, audioOpen, setAudioOpen, stateOpen, setStateOpen, plOpen, setPlOpen, ended, setEnded, shownPlayed, setShownPlayed } = screen;
  const { videos } = useStore();
  const [v, setV] = useState<VideoDto | null | undefined>(undefined);
  const session = useSession();

  const [gone, setGone] = useState(false); // the server says this Video was deleted
  const deletingHere = useRef(false); // the Delete dialog on this screen leaves by itself

  // load, then poll: Root availability changes under a playing Copy are seen here (spec 4.2)
  useEffect(() => {
    setLastPlayed(videoId);
    setV(undefined);
    let alive = true;
    setGone(false);
    const lost = (e: unknown) => {
      // inside a Playlist, a Video deleted while it plays is left for the next Entry
      if (!alive || !isGone(e) || deletingHere.current || !playlistFor(loadPlaylist(), videoId)) return;
      setV(null);
      setGone(true);
    };
    api.video(videoId).then((r) => alive && setV(r)).catch((e) => alive && (setV(null), setGone(isGone(e))));
    const timer = setInterval(() => {
      api.video(videoId).then((r) => alive && setV(r)).catch(lost);
    }, POLL_MS);
    // a conflict reload, an Elevation or a Repoint changed this Video elsewhere on the page (writeLink.ts)
    const changed = (e: Event) => void ((e as CustomEvent<{ videoId: string }>).detail?.videoId === videoId && api.video(videoId).then((r) => alive && setV(r)).catch(lost));
    window.addEventListener(RELOADED_EVENT, changed);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener(RELOADED_EVENT, changed);
    };
  }, [videoId]);

  // Playing from: the snapshot taken when this Video was opened from a list; library order otherwise
  const [snapVersion, setSnapVersion] = useState(0);
  useEffect(() => onPlayingFromChange(() => setSnapVersion((n) => n + 1)), []);
  const playingFrom = useMemo(
    () => resolvePlayingFrom(loadPlayingFrom(), videoId, videos ? videos.map((x) => x.id) : [videoId]),
    [videoId, videos, snapVersion],
  );
  useEffect(() => {
    // keep the library-order fallback across a reload; never replace a list snapshot that still holds the Video
    if (videos && playingFrom.source === "library" && loadPlayingFrom()?.ids.includes(videoId) !== true) savePlayingFrom("library", playingFrom.ids);
  }, [playingFrom, videos, videoId]);

  const byId = useMemo(() => new Map((videos ?? []).map((x) => [x.id, x])), [videos]);
  const pos = positionIn(playingFrom, videoId);

  const onStep = useCallback(
    (dir: 1 | -1): string | null => {
      // Videos with no Available Copy are skipped: stepping onto one would only show "Copy unavailable"
      const to = stepFrom(playingFrom, videoId, dir, (id) => byId.get(id)?.available ?? true);
      if (to == null) return null;
      navigate(playHref(to));
      return `${dir > 0 ? "Next" : "Previous"}: ${byId.get(to)?.title ?? `Video ${to}`}`;
    },
    [playingFrom, videoId, byId],
  );

  // ---- Playlist (spec 4.8) ----
  // Opening a Video by any route (r, URL, grid, search, `<` `>`, Back, Forward): in the Playlist the cursor moves to its
  // Entry, outside it the Playlist ends and the Player is back to plain Playing from.
  const [, setPlTick] = useState(0);
  useEffect(() => onPlaylistChange(() => setPlTick((n) => n + 1)), []);
  const [nonce, setNonce] = useState(0); // a new Entry of the same Video opens a fresh Player (it opens at the Entry's start)
  // a layout effect: the Player must not see the new address with the old Entry
  useLayoutEffect(() => {
    const pl = loadPlaylist();
    if (!pl) return;
    const next = followAddress(pl, videoId, addressEntry);
    if (!next) return endPlaylist();
    keepEntry(next.order[next.cursor]!);
    if (next.cursor === pl.cursor) return;
    updatePlaylist(next);
    setPlTick((n) => n + 1); // on the first mount the subscription above is not there yet
    setNonce((n) => n + 1);
  }, [videoId, t, addressEntry]);
  const playlist = playlistFor(loadPlaylist(), videoId);
  const playable = playableIn(videos ? byId : null);
  useEffect(() => {
    const missing = videos ? (loadPlaylist()?.entries ?? []).filter((e) => !byId.has(e.videoId) && !rechecked.has(e.videoId)) : [];
    if (!missing.length) return;
    for (const e of missing) rechecked.add(e.videoId);
    void loadVideos();
  }, [videos]);
  const title = (id: string) => byId.get(id)?.title ?? `Video ${id}`;

  /** Make `pl`'s current Entry the one on screen: a Chapter Entry opens at its Chapter's start. */
  const goTo = (pl: Playlist, replace = false) => {
    const e = current(pl)!;
    const open = (at: number | null, next: Playlist) => {
      updatePlaylist(next);
      if (e.videoId === videoId) setNonce((n) => n + 1);
      navigate(playHref(e.videoId, at), { entry: next.order[next.cursor], replace });
    };
    if (e.chapterId === undefined) return open(null, pl);
    const from = e.videoId === videoId && chaptersRef.current.length ? Promise.resolve(chaptersRef.current) : api.chapters(e.videoId).catch(() => []);
    void from.then((list) => {
      const c = list.find((x) => x.id === e.chapterId);
      open(c ? c.startS : null, c ? pl : widenToVideo(pl)); // a deleted Chapter plays as the Video
    });
  };
  const playlistNext = (via: "end" | "key"): { kind: Move["kind"]; label: string | null } => {
    const pl = loadPlaylist();
    if (!pl) return { kind: "none", label: null };
    const m = nextEntry(pl, via, playable);
    if (m.kind === "move") {
      goTo(m.pl);
      return { kind: "move", label: nextLabel(title(current(m.pl)!.videoId)) };
    }
    if (m.pl !== pl) updatePlaylist(m.pl); // a one-Entry list wrapping reshuffles
    return { kind: m.kind, label: null };
  };
  const playlistPrev = (): string | null => {
    const pl = loadPlaylist();
    const back = pl && prevEntry(pl, playable);
    if (!back) return null;
    goTo(back);
    return prevLabel(title(current(back)!.videoId));
  };
  const playlistShuffle = (): string => {
    const pl = loadPlaylist();
    if (pl) {
      updatePlaylist(toggleShuffle(pl));
      return shuffleLabel(loadPlaylist()!);
    }
    if (!videos) return "Library is still loading";
    const started = libraryPlaylist(videos.map((x) => x.id), videoId);
    if (!started) return "This Video is not in the library";
    startPlaylist(started.entries, { source: "library-all", shuffled: true, startAt: started.order[0] });
    keepEntry(started.order[0]!);
    return shuffleStartLabel(started.entries.length);
  };
  const playlistRepeat = (): string => {
    const pl = loadPlaylist();
    if (!pl) return "Repeat: one";
    updatePlaylist(cycleRepeat(pl));
    return repeatLabel(loadPlaylist()!);
  };

  const panelPl = loadPlaylist();
  const closePanel = () => (setPlOpen(false), ctl.current?.focus());
  const say = (t: string | null) => t && ctl.current?.say(t);
  const jumpEntry = (entryIndex: number) => {
    const pl = loadPlaylist();
    if (!pl) return;
    if (videos && !byId.has(pl.entries[entryIndex]!.videoId)) return say("This Video was deleted");
    goTo(jumpTo(pl, entryIndex));
  };

  // The current Entry's Video is deleted: go on to the next Entry, in place of this history entry so Back still leaves.
  // With nowhere to go (the end with Repeat off, or nothing left) the panel stays up as the way on.
  useEffect(() => {
    if (!gone || !videos) return; // which other Videos are deleted is not known until the library has loaded
    removeVideo(videoId);
    const pl = playlistFor(loadPlaylist(), videoId);
    if (!pl) return;
    const m = nextEntry(pl, "key", (id) => id !== videoId && playable(id));
    if (m.kind === "move") return goTo(m.pl, true);
    setEnded(markEnded(pl, playlistStarts()));
    setPlOpen(true);
  }, [gone, !!videos]);

  const refresh = () => api.video(videoId).then(setV).catch(() => {});

  // ---- Chapters (spec 5.3) ----
  const [chapters, setChapters] = useState<ChapterDto[]>([]);
  const [loaded, setLoaded] = useState<"ok" | "failed" | null>(null); // the first read of the Chapters
  const [newId, setNewId] = useState<string | null>(null);
  const [curId, setCurId] = useState<string | null>(null);
  const [loopId, setLoopId] = useState<string | null>(null); // `L`: the Chapter the Player loops
  const ctl = useRef<PlayerCtl | null>(null);
  const chaptersRef = useRef<ChapterDto[]>([]);
  const playhead = useRef(0);
  const pointCurrent = () => setCurId(chapterAt(chaptersRef.current, playhead.current)?.id ?? null);
  const acceptChapters = (list: ChapterDto[]) => {
    chaptersRef.current = list;
    setChapters(list);
    pointCurrent();
    // the Library's in-memory copy carries chapterCount: keep it right
    void api.video(videoId).then((fresh) => (replaceVideo(fresh), setV(fresh))).catch(() => {});
  };
  useEffect(() => {
    chaptersRef.current = [];
    setChapters([]);
    setNewId(null);
    setCurId(null);
    playhead.current = 0;
    let alive = true;
    api.chapters(videoId).then((list) => alive && (chaptersRef.current = list, setChapters(list), setLoaded("ok"), pointCurrent())).catch(() => alive && setLoaded("failed"));
    return () => {
      alive = false;
    };
  }, [videoId]);
  const onTime = useCallback((t: number) => {
    playhead.current = t;
    const id = chapterAt(chaptersRef.current, t)?.id ?? null;
    setCurId((cur) => (cur === id ? cur : id));
  }, []);
  const addChapter = async (t?: number) => {
    const at = t ?? ctl.current?.time() ?? playhead.current;
    catchTyping(); // keys typed before the new card opens must not reach the Player
    try {
      if (!v) return;
      const c = await writeLink(v, { kind: "chapter.add", chapter: { startS: at } });
      setNewId(c.id);
      acceptChapters(await api.chapters(videoId));
    } catch (e) {
      ctl.current?.say(apiError(e));
      ctl.current?.focus();
    }
  };
  const marks = useMemo(() => chapters.map((c) => ({ id: c.id, startS: c.startS, title: c.title || "untitled", suggested: c.suggested })), [chapters]);
  const curChapter = chapters.find((c) => c.id === curId) ?? null;

  // The State panel (`i`): in the drawer slot while no lyrics are shown, under the Player otherwise.
  const stateHost = useRef<HTMLDivElement>(null);
  const [, bump] = useState(0);
  useEffect(() => bump((n) => n + 1), [stateOpen]); // the host div mounts in this render; the Player portals into it on the next

  // The Audio panel (`a`, spec 4.7) takes the drawer slot; opening it closes State and Lyrics, and vice versa.
  // The Video's settings load with it and every change is written back (debounced); the defaults clear the row.
  const toggleAudio = () => {
    setAudioOpen((on) => {
      if (!on) (setStateOpen(false), setDrawer(false));
      return !on;
    });
  };
  const [audio, setAudio] = useState<AudioState | undefined>(undefined);
  // the debounced write: the state waiting to go out, and its timer
  const audioWrite = useRef<{ timer: ReturnType<typeof setTimeout>; state: AudioState } | null>(null);
  /** Sends the waiting write now. On leave (another Video, another page, the tab closing) it goes out with
   *  `keepalive`, so a change made in the last 400 ms is saved too (WEB-3). */
  const flushAudio = (leaving: boolean) => {
    const w = audioWrite.current;
    if (!w) return;
    clearTimeout(w.timer);
    audioWrite.current = null;
    void api.setAudio(videoId, isDefaultAudio(w.state) ? null : w.state, { keepalive: leaving }).catch((e) => !leaving && ctl.current?.say(apiError(e)));
  };
  // home-server-spec §5.4: a `home_video` row plays with the Home Server's saved Audio settings, read-only here
  const homeOnly = v === undefined ? undefined : !!v?.homeOnly;
  const readOnlyAudio = useRef(false);
  readOnlyAudio.current = !!homeOnly;
  useEffect(() => {
    if (homeOnly === undefined) return; // the Video is still loading: which settings apply is not known yet
    let alive = true;
    (homeOnly ? api.homeAudio : api.audio)(videoId).then((r) => alive && setAudio(r.state ?? DEFAULT_AUDIO)).catch(() => alive && setAudio(DEFAULT_AUDIO));
    const onHide = () => flushAudio(true);
    window.addEventListener("pagehide", onHide);
    return () => {
      alive = false;
      window.removeEventListener("pagehide", onHide);
      flushAudio(true);
    };
  }, [videoId, homeOnly]);
  const changeAudio = (patch: Partial<AudioState>) =>
    !readOnlyAudio.current &&
    setAudio((prev) => {
      // functional: two changes in one tick (a click and a slider, say) must both land
      const next = { ...(prev ?? DEFAULT_AUDIO), ...patch };
      if (audioWrite.current) clearTimeout(audioWrite.current.timer);
      audioWrite.current = { state: next, timer: setTimeout(() => flushAudio(false), 400) };
      return next;
    });
  const [presets, setPresets] = useState<AudioPreset[]>([]);
  useEffect(() => {
    if (audioOpen) api.audioPresets().then(setPresets).catch(() => {});
  }, [audioOpen]);
  const savePreset = async (name: string, eq: number[]) => {
    await api.savePreset(name, eq);
    setPresets(await api.audioPresets());
  };
  const deletePreset = async (name: string) => {
    await api.deletePreset(name).catch((e) => ctl.current?.say(apiError(e)));
    setPresets(await api.audioPresets());
  };

  const [deleting, setDeleting] = useState(false);
  const deleted = useRef(false);
  const closeDrawer = () => {
    setDrawer(false);
    setFocusDrawer(false);
    if (lyrics) navigate(playHref(videoId, t), { replace: true });
    document.querySelector<HTMLElement>("[data-player]")?.focus({ preventScroll: true });
  };
  // `y`: the drawer, when there is a Song to show (the Chapter's or the Video's)
  const toggleLyrics = (): string | null => {
    if (drawer) return (closeDrawer(), null);
    if (!lyrics && !(v && lyricsTarget(curChapter, v))) return "no lyrics: this Video has no Song";
    setDrawer(true);
    setFocusDrawer(true);
    return null;
  };
  // The Chapter the playhead is in, if it has a Song; else the Video's own Song (spec 5.4). While the lyrics editor is
  // open the drawer stays on the Song it was opened for, so a Chapter change under the playhead does not throw the
  // draft away (WEB-4). A Song chosen in the search box (`?lyrics=`) is the user's own move and wins; the draft is kept
  // in the editor's stash and offered back either way.
  const [pinned, setPinned] = useState<{ songId: string; versionId: string | null; fromChapter: boolean } | null>(null);
  const target = lyrics
    ? { songId: lyrics, versionId: lyricsVersion, fromChapter: false }
    : (pinned ?? (v ? lyricsTarget(curChapter, v) : null));
  const onEditing = (on: boolean) => setPinned(on && !lyrics ? target : null);

  // `t` (spec 7.4): the Chapter the playhead is in, then the Video's own Song
  const studioSongs = useRef<string[]>([]);
  studioSongs.current = [...new Set([curChapter?.songId, v?.songId].filter((x): x is string => !!x))];

  const entry = playlist ? entryRange(current(playlist), chapters, v?.durationS ?? null) : null;

  // A Chapter Entry opens at its Chapter's start however the Video was opened; `?t=` wins. So its Player waits for the
  // Chapters. The start is taken once per Player: a later change to the Chapter must not seek.
  const waiting = !loaded && !!playlist && current(playlist)!.chapterId !== undefined;
  const playerKey = `${videoId}:${nonce}`;
  const opened = useRef<{ key: string; at: number | null }>({ key: "", at: null });
  if (v && !waiting && opened.current.key !== playerKey) opened.current = { key: playerKey, at: entry?.start || null };
  useLayoutEffect(() => {
    const pl = playlistFor(loadPlaylist(), videoId);
    if (pl && loaded === "ok") updatePlaylist(settleOpening(pl, chaptersRef.current, byId.get(videoId)?.durationS ?? v?.durationS ?? null, t));
  }, [loaded, t, addressEntry]);

  const panelOpen = plOpen && !!loadPlaylist();
  const drawerOpen = (audioOpen && !drawer && !!audio) || (!drawer && stateOpen) || drawer;

  const panel = panelOpen && panelPl && (
    <PlaylistPanel
      playlist={panelPl}
      gen={playlistStarts()}
      videos={byId}
      loading={!videos}
      ended={endedShows(ended, panelPl, playlistStarts())}
      showPlayed={showPlayedFor(shownPlayed, playlistStarts())}
      onShowPlayed={() => setShownPlayed((s) => toggleShowPlayed(s, playlistStarts()))}
      onJump={jumpEntry}
      onPrev={() => say(playlistPrev())}
      onNext={() => say(playlistNext("key").label)}
      onShuffle={() => say(playlistShuffle())}
      onRepeat={() => say(playlistRepeat())}
      onClose={closePanel}
    />
  );

  if (v === undefined || (v && waiting)) return <div class="np"><p class="muted">Loading…</p></div>;
  if (v === null || v.id !== videoId) {
    return (
      <div class="np">
        <div class="np-main"><div class="empty-state">No such Video.</div></div>
        {panel && <div class="drawer-wrap">{panel}</div>}
      </div>
    );
  }

  // §7.3: edit controls on a Shared Video follow the session (hidden for a Member, disabled when offline or unsettled).
  // home-server-spec §5.2: a `home_video` row is read-only here (no tag or Chapter editing, no Share)
  const gate = v.homeOnly ? "hidden" : editGate(v, session);
  const gated = (el: preact.ComponentChild) => (gate === "enabled" ? el : gate === "disabled" ? <fieldset class="editgate" disabled title={EDIT_DISABLED_NOTICE}>{el}</fieldset> : null);
  // §7.1: Not on this machine puts the panel where the Player would be; the poll above swaps the Player in when a
  // scan finds a Copy.
  const notHere = isNotHere(v);

  return (
    <div class="np">
      <div class="np-main">
        {notHere ? <NotHerePanel video={v} /> : <Player key={playerKey} video={v} playlist={playlist} entry={entry} onPlaylistNext={playlistNext} onPlaylistPrev={playlistPrev} onPlaylistShuffle={playlistShuffle} onPlaylistRepeat={playlistRepeat} onPlaylistEnded={() => { const pl = loadPlaylist(); if (pl) setEnded(markEnded(pl, playlistStarts())); }} onPlaylistPanelToggle={() => setPlOpen(!plOpen && !!loadPlaylist())} playlistPanelOpen={plOpen} onPlaylistWiden={() => { const pl = loadPlaylist(); if (pl) updatePlaylist(widenToVideo(pl)); }} startT={t ?? opened.current.at} chapters={marks} onStep={onStep} onChapterLoop={setLoopId} onAddChapter={gate === "enabled" ? (at) => void addChapter(at) : undefined} onTime={onTime} ctl={ctl} studioSongs={() => studioSongs.current} stateOpen={stateOpen} onVideo={setV} onStateToggle={() => (setAudioOpen(false), setStateOpen((on) => !on))} stateHost={drawer ? undefined : stateHost} onLyricsToggle={toggleLyrics} audioOpen={audioOpen} onAudioToggle={toggleAudio} audioSettings={audio} />}
        <div class="np-head">
          <div class="np-titlerow">
            <div class="np-titles">
              <HeaderTitle video={v} onChange={setV} locked={gate !== "enabled"} />
              {v.titleLatin && <div class="latin muted">{v.titleLatin}</div>}
            </div>
            <span class="from mono" title="< and > step through this list">
              Playing from: {SOURCE_LABEL[playingFrom.source]}
              {pos && <> · {pos.n} of {pos.total}</>}
            </span>
          </div>
          <div class="np-meta">
            {!notHere && <WhereIcon video={v} />}
            {sharingMark(v, !!session.record?.grantLevel) === "unshared" && <UnsharedMark />}
            <button
              class="favtoggle"
              aria-pressed={!!v.favoritedAt}
              aria-label={v.favoritedAt ? "Remove from Favorites" : "Add to Favorites"}
              title={v.favoritedAt ? "Favorite: click to remove" : "Click to add to Favorites"}
              onClick={() => {
                void toggleFavorite("video", v.id).then(refresh);
                document.querySelector<HTMLElement>("[data-player]")?.focus({ preventScroll: true });
              }}
            >
              <FavoriteBadge off={!v.favoritedAt} />
            </button>
            {gated(<RelocateButton video={v} onChange={setV} />)}
            {!notHere && (
              // The TV goes on from here; this Player pauses once the TV took it. Nothing played yet: as the address says.
              <SendToTvButton video={v} class="tvb np-tv" at={() => ctl.current?.position() ?? t} onPress={() => ctl.current?.focus()} onSent={() => ctl.current?.hold()} />
            )}
            <span class="mono dim">{fmtDuration(v.durationS)}</span>
            <button class={`btn small lyricsbtn${drawer ? " on" : ""}`} aria-pressed={drawer} aria-controls="lyrbody" title="Lyrics drawer (y while the Player has focus)" onClick={() => (drawer ? closeDrawer() : (setDrawer(true), setFocusDrawer(true)))}>
              Lyrics
            </button>
            {gated(<AcceptAll video={v} onChange={setV} />)}
          </div>
          <fieldset class="editgate" data-edit={gate} disabled={gate !== "enabled"}>
            <HeaderFields video={v} onChange={setV} />
          </fieldset>
          {gate === "disabled" && <p class="edit-notice dim">{EDIT_DISABLED_NOTICE}</p>}
        </div>
        <ChapterStrip video={v} chapters={chapters} curId={curId} loopId={loopId} ctl={ctl} newId={newId} onList={acceptChapters} onAdd={() => void addChapter()} gate={gate} onNewDone={() => setNewId(null)} />
        {v.youtubeId && (
          <div class="np-source dim">
            YouTube:{" "}
            <a href={`https://www.youtube.com/watch?v=${v.youtubeId}`} target="_blank" rel="noopener noreferrer" title="Open the YouTube page in your browser">
              youtube.com/watch?v={v.youtubeId}
            </a>
          </div>
        )}
        {v.instagramId && (
          <div class="np-source dim">
            Instagram:{" "}
            <a href={`https://www.instagram.com/p/${v.instagramId}/`} target="_blank" rel="noopener noreferrer" title="Open the Instagram post in your browser">
              instagram.com/p/{v.instagramId}
            </a>
          </div>
        )}
        {v.rutubeId && (
          <div class="np-source dim">
            Rutube:{" "}
            <a href={`https://rutube.ru/video/${v.rutubeId}/`} target="_blank" rel="noopener noreferrer" title="Open the Rutube page in your browser">
              rutube.ru/video/{v.rutubeId}/
            </a>
          </div>
        )}
        {gate !== "hidden" && (
          <div class="np-delete">
            <button class="btn small danger" disabled={gate === "disabled"} title={gate === "disabled" ? EDIT_DISABLED_NOTICE : undefined} onClick={() => (setDeleting(true), (deletingHere.current = true))}>
              Delete from library…
            </button>
          </div>
        )}
        {deleting && (
          <DeleteVideoDialog
            video={v}
            onDeleted={() => (deleted.current = true)}
            onClose={() => {
              setDeleting(false);
              deletingHere.current = false;
              if (deleted.current) navigate("/");
              else ctl.current?.focus();
            }}
          />
        )}
      </div>
      {(drawerOpen || panelOpen) && (
        <div class="drawer-wrap">
          {audioOpen && !drawer && audio && (
            <AudioPanel
              vid={{ get current() { return ctl.current?.video() ?? null; } }}
              state={audio}
              onChange={changeAudio}
              onReset={() => changeAudio(DEFAULT_AUDIO)}
              presets={presets}
              onSavePreset={savePreset}
              onDeletePreset={deletePreset}
              onClose={() => (setAudioOpen(false), ctl.current?.focus())}
              copies={v.copies}
              readOnly={v.homeOnly ? (v.home?.server ?? "the Home Server") : undefined}
            />
          )}
          {!drawer && stateOpen && <div class="drawer statehost" ref={stateHost} />}
          {drawer &&
            (target ? (
              <LyricsReader key={target.fromChapter ? "chapter" : target.songId} songId={target.songId} versionId={target.versionId} fromChapter={target.fromChapter} onClose={closeDrawer} onPickVersion={gate === "enabled" && !target.fromChapter && !lyrics && v.songId === target.songId ? (versionId) => void writeLink(v, { kind: "video.update", patch: { versionId } }).then((fresh) => (replaceVideo(fresh), setV(fresh))).catch(() => {}) : undefined} onChangeSong={gate === "enabled" && !target.fromChapter && !lyrics && v.songId === target.songId ? (songId) => void writeLink(v, { kind: "video.update", patch: { songId } }).then((fresh) => (replaceVideo(fresh), setV(fresh))).catch(() => {}) : undefined} autoFocus={focusDrawer} onFocused={() => setFocusDrawer(false)} shared={v.shared} onEditingChange={onEditing} />
            ) : (
              <aside class="drawer" tabIndex={-1} data-lyrics-drawer="" onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), closeDrawer())}>
                <div class="hd"><div class="row"><span class="ttl">Lyrics</span><button class="ib" aria-label="Close lyrics" onClick={closeDrawer}><CloseIcon /></button></div></div>
                <div class="body"><p class="empty">no lyrics: this Video has no Song. Set one with the Song row, or search for a Song.</p></div>
              </aside>
            ))}
          {panel}
        </div>
      )}
    </div>
  );
}
