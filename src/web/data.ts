// Client-side data: the whole library (~1100 Videos) is fetched once and filtered in memory (ticket #23).
import { useEffect, useRef, useState } from "preact/hooks";
import type { AudioPreset, AudioState } from "../shared/audio";
import { pickRandomVideo } from "../shared/random";
import type { DumpHitDto, SongStudioDto, StudioStateDto } from "../shared/studio";
import type { VersionInput } from "../shared/lyrics/types";
import type { ArtistDto, HomeApprovalsDto, TvStateDto,ChapterCreate, ChapterDto, ChapterPatch, FavoriteItem, KeyframeStatusDto, LocalSongCreate, OnboardingDto, ScanDto, SearchResponse, SongDto, SongListDto, VideoDto, VideoPatch, SendToTvDto } from "../shared/types";
import { isUuid } from "../shared/ids";
import type { HomeStatusDto, HomeSyncDto, HomeTestDto, ServeSettingsDto } from "../shared/types";
import { navigate, PLAY_PATH, playHref } from "./router";
import { syncLanded, withFavorite, type SyncSeen } from "../shared/clientCache";
import { useSession } from "./session";
import { RELOADED_EVENT } from "./writeLink";

async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return (await r.json()) as T;
}

async function post<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text().catch(() => "")}`);
  return (await r.json()) as T;
}

/** The server's `{error}` message out of an Error thrown by `get`/`post`/`send`, else the raw text. */
export function apiError(e: unknown): string {
  const m = String((e as Error)?.message ?? e).replace(/^\/api\/\S+: \d+ /, "");
  try {
    const j = JSON.parse(m) as { error?: string };
    if (j.error) return j.error;
  } catch {}
  return m;
}

async function send<T>(method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, body?: unknown, opts: { keepalive?: boolean } = {}): Promise<T> {
  const r = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), keepalive: opts.keepalive });
  if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text().catch(() => "")}`);
  return (await r.json()) as T;
}

const songCache = new Map<string, Promise<SongDto>>();

/** Forgets a cached Song (a Local Version was written, or a Local Song renamed) so the next read is fresh. */
export const forgetSong = (id: string) => void songCache.delete(id);
/** Forgets every cached Song (a Sync changed the Local copy). */
export const forgetAllSongs = () => songCache.clear();

/** Fired with the status each Player check brings, so the Home menu and the grid follow a drop or a return (§9). */
export const HOME_PING_EVENT = "tuva-home-ping";

export const api = {
  /** The Library Server (docs/tv-spec.md 2): state, turn on/off, and the Approved TVs prompt. */
  tv: () => get<TvStateDto>("/api/tv"),
  homeApprovals: () => get<HomeApprovalsDto>("/api/home/approvals"),
  homeApprove: (ip: string, allow: boolean, mac: boolean) => post<HomeApprovalsDto>(`/api/home/approvals/${encodeURIComponent(ip)}`, { allow, mac }),
  /** Send to TV (tv-spec 12): the connected TVs, and "play this on that one now" (`startS` null: Resume). */
  sendTvs: () => get<SendToTvDto>("/api/send-to-tv"),
  sendToTv: (tv: string, videoId: string, startS: number | null) => post<{ ok: true; name: string }>("/api/send-to-tv", { tv, videoId, startS }),
  /** This Mac's Home Server (home-server-spec §4.1, §5.1): setting, Test, connect / refresh of the home index. */
  home: () => get<HomeStatusDto | null>("/api/home"),
  setHome: (p: { address?: string | null; self?: boolean }) => post<HomeStatusDto>("/api/home", p),
  testHome: (address: string) => post<HomeTestDto>("/api/home/test", { address }),
  refreshHome: (force: boolean) => post<HomeStatusDto>("/api/home/refresh", { force }),
  /** Health only, now (the Player's check while a Home Server stream plays, home-server-spec §9). */
  pingHome: () =>
    post<HomeStatusDto>("/api/home/refresh", { health: true }).then((st) => {
      window.dispatchEvent(new CustomEvent(HOME_PING_EVENT, { detail: st })); // the Home menu and the grid follow
      return st;
    }),
  /** Resume and Favorites through the Home Server (home-server-spec §6). */
  homeSync: () => get<HomeSyncDto | null>("/api/home/sync"),
  /** §6.2 first connect: Export Favorites… (the save dialog), then this Mac's Favorites replace the Home Server's. */
  firstSync: () => post<{ cancelled: true } | { ok: true; path: string; exported: number; replaced: { backup: string }; sync: HomeSyncDto }>("/api/home/first-sync", {}),
  exportFavorites: () => post<{ cancelled: true } | { path: string; count: number }>("/api/favorites/export", {}),
  importFavorites: () => post<{ cancelled: true } | { path: string; applied: number; older: number; unknown: number }>("/api/favorites/import", {}),
  tvOn: () => post<TvStateDto>("/api/tv/on"),
  tvOff: () => post<TvStateDto>("/api/tv/off"),
  tvApprove: (ip: string, mac: boolean) => post<TvStateDto>("/api/tv/approve", { ip, mac }),
  tvDeny: (ip: string) => post<TvStateDto>("/api/tv/deny", { ip }),
  /** Serve on launch / Open at login (home-server-spec §2.2). */
  serveSettings: () => get<ServeSettingsDto>("/api/serve-on-launch"),
  setServeSettings: (p: { serveOnLaunch?: boolean; openAtLogin?: boolean }) => post<ServeSettingsDto>("/api/serve-on-launch", p),
  tvRemove: (ip: string) => send<TvStateDto>("DELETE", `/api/tv/approved/${encodeURIComponent(ip)}`),
  /** A Song with its Versions and the Videos performing it. Cached: local edits call forgetSong, a Sync clears the
   *  cache (useReloadAfterSync), and so does a Video's Song pointer changing (replaceVideo). Readers of `videos` (who
   *  performs it), which a Chapter's Song link also changes, pass `fresh` to read it again. */
  song: (id: string, opts: { fresh?: boolean } = {}): Promise<SongDto> => {
    if (opts.fresh) forgetSong(id);
    let p = songCache.get(id);
    if (!p) {
      p = get<SongDto>(`/api/songs/${encodeURIComponent(id)}`);
      p.catch(() => songCache.delete(id));
      songCache.set(id, p);
    }
    return p;
  },
  patchVideo: (id: string, patch: VideoPatch) => send<VideoDto>("PATCH", `/api/videos/${id}`, patch),
  /** One more view of the Video; the answer is the updated Video. */
  recordView: (id: string) => send<VideoDto>("POST", `/api/videos/${id}/view`),
  resetViews: (id: string) => send<VideoDto>("DELETE", `/api/videos/${id}/view`),
  /** Delete the Video from the library; `media` also moves its files to the Trash. */
  deleteVideo: (id: string, media: boolean) =>
    send<{ deleted: true; trashed: string[]; kept: { path: string; reason: string }[]; tombstoned: boolean }>("DELETE", `/api/videos/${id}`, { media }),
  /** Show the Copy's file in the Finder. */
  revealCopy: (id: number) => send<{ ok: true }>("POST", `/api/copies/${id}/reveal`),
  /** The Copy's keyframe index (spec 4.1): `ready` with the times, `indexing` while ffprobe reads it, `none` when it cannot be made now. */
  /** A Copy's keyframe index, by its route (`copyRoutes`: this Mac's, or the Home Server's through `/home`). */
  keyframes: (url: string) => get<KeyframeStatusDto>(url),
  relocate: (videoId: string, body: { path: string; copyId?: number | null; merge?: boolean }) => post<VideoDto>(`/api/videos/${videoId}/relocate`, body),
  chooseFile: (start: string) => post<{ path?: string; cancelled?: true }>("/api/choose-file", { start }),
  /** The A-B loop kept on a Video; null clears it (spec 4.3). */
  setLoop: (id: string, loop: { a: number; b: number } | null) => post<{ id: string; loop: { a: number; b: number } | null }>(`/api/videos/${id}/loop`, { loop }),
  setVideoArtists: (id: string, artistIds: string[]) => send<VideoDto>("PUT", `/api/videos/${id}/artists`, { artistIds }),
  createArtist: (name: string) => post<{ id: string; name: string; local: boolean; created: boolean }>("/api/artists", { name }),
  // Local Songs and Local Versions (lyrics written here, outside the archive).
  createSong: (body: LocalSongCreate) => post<{ id: string; name: string; englishName: string | null; local: boolean; created: boolean }>("/api/songs", body),
  patchSong: (id: string, body: Partial<LocalSongCreate>) => send<{ id: string; name: string; englishName: string | null }>("PATCH", `/api/songs/${encodeURIComponent(id)}`, body).finally(() => forgetSong(id)),
  deleteSong: (id: string) => send<{ deleted: true }>("DELETE", `/api/songs/${encodeURIComponent(id)}`).finally(() => forgetSong(id)),
  addVersion: (songId: string, body: VersionInput) => post<{ id: string }>(`/api/songs/${encodeURIComponent(songId)}/versions`, body).finally(() => forgetSong(songId)),
  patchVersion: (songId: string, id: string, body: VersionInput) => send<{ id: string }>("PATCH", `/api/versions/${encodeURIComponent(id)}`, body).finally(() => forgetSong(songId)),
  deleteVersion: (songId: string, id: string) => send<{ deleted: true }>("DELETE", `/api/versions/${encodeURIComponent(id)}`).finally(() => forgetSong(songId)),
  chapters: (videoId: string) => get<ChapterDto[]>(`/api/videos/${videoId}/chapters`),
  // Audio settings (spec 4.7): per Video; `state: null` clears them. Presets: built-in and custom EQ curves.
  audio: (videoId: string) => get<{ state: AudioState | null }>(`/api/videos/${videoId}/audio`),
  /** home-server-spec §5.4: a `home_video` row's Audio settings, the Home Server's (read-only here). */
  homeAudio: (videoId: string) => get<{ state: AudioState | null }>(`/home/api/videos/${videoId}/audio`),
  /** `keepalive`: the request outlives the page (a write flushed as the Video or the tab goes away). */
  setAudio: (videoId: string, state: AudioState | null, opts: { keepalive?: boolean } = {}) => send<{ state: AudioState | null }>("PUT", `/api/videos/${videoId}/audio`, { state }, opts),
  audioPresets: () => get<AudioPreset[]>("/api/audio-presets"),
  savePreset: (name: string, eq: number[]) => send<AudioPreset>("PUT", `/api/audio-presets/${encodeURIComponent(name)}`, { eq }),
  deletePreset: (name: string) => send<{ deleted: true }>("DELETE", `/api/audio-presets/${encodeURIComponent(name)}`),
  addChapter: (videoId: string, body: ChapterCreate) => post<ChapterDto>(`/api/videos/${videoId}/chapters`, body),
  patchChapter: (id: string, patch: ChapterPatch) => send<ChapterDto>("PATCH", `/api/chapters/${id}`, patch),
  deleteChapter: (id: string) => send<{ deleted: true; tombstoned: boolean }>("DELETE", `/api/chapters/${id}`),
  confirmChapter: (id: string) => post<ChapterDto>(`/api/chapters/${id}/confirm`),
  rejectChapter: (id: string) => post<{ rejected: true }>(`/api/chapters/${id}/reject`),
  confirmAllChapters: (videoId: string) => post<{ confirmed: number; chapters: ChapterDto[] }>(`/api/videos/${videoId}/chapters/confirm-all`),
  // Studio playback (spec 7). Transport calls answer with the new StudioStateDto.
  studio: (songId: string) => get<SongStudioDto>(`/api/songs/${encodeURIComponent(songId)}/studio`),
  // not `get`: the body says why a search failed (Music.app refused)
  studioSearch: async (q: string) => {
    const r = await fetch(`/api/studio/search?q=${encodeURIComponent(q)}`);
    if (!r.ok) throw new Error(await r.text());
    return (await r.json()) as { results: DumpHitDto[] };
  },
  studioState: () => get<StudioStateDto>("/api/studio/state"),
  studioPlay: (studioTrackId: number, owner: string) => post<StudioStateDto>("/api/studio/play", { studioTrackId, owner }),
  studioPause: () => post<StudioStateDto>("/api/studio/pause"),
  studioResume: () => post<StudioStateDto>("/api/studio/resume"),
  // keepalive: a stop sent while the page unloads must still arrive
  studioStop: (owner?: string) => fetch("/api/studio/stop", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ owner }) }),
  studioSeek: (position: number) => post<StudioStateDto>("/api/studio/seek", { position }),
  studioLoop: (active: boolean) => post<StudioStateDto>("/api/studio/loop", { active }),
  matchTrack: (mirrorTrackId: string, persistentId: string) => post<{ id: number }>(`/api/tracks/${mirrorTrackId}/match`, { persistentId }),
  addLocal: (songId: string, persistentId: string) => post<{ id: number }>(`/api/songs/${songId}/studio`, { persistentId }),
  confirmStudio: (id: number) => post<{ id: number }>(`/api/studio-tracks/${id}/confirm`),
  removeStudio: (id: number) => send<{ removed: true; tombstoned: boolean }>("DELETE", `/api/studio-tracks/${id}`),
  videos: () => get<VideoDto[]>("/api/videos"),
  video: (id: string) => get<VideoDto>(`/api/videos/${id}`),
  artists: () => get<ArtistDto[]>("/api/artists"),
  songs: () => get<SongListDto[]>("/api/songs"),
  favorites: () => get<FavoriteItem[]>("/api/favorites"),
  scan: () => get<ScanDto>("/api/scan"),
  search: (q: string, signal?: AbortSignal, limit?: number) => get<SearchResponse>(`/api/search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ""}`, signal),
  rescan: () => post<{ queued: number[] }>("/api/rescan"),
  /** First launch (sharing-spec §8.4): which surface to show, choosing the Root (starts its first scan), the bar. */
  onboarding: () => get<OnboardingDto>("/api/onboarding"),
  addRoot: (path: string) => post<{ root: { id: number; path: string }; onboarding: OnboardingDto }>("/api/roots", { path }),
  dismissRootBar: () => post<OnboardingDto>("/api/onboarding/dismiss-bar"),
  quit: () => post<{ quitting: true }>("/api/quit"),
  setFavorite: (kind: "video" | "chapter", id: string, favorite?: boolean) =>
    post<{ favorite: boolean; favoritedAt: string | null }>(`/api/${kind === "video" ? "videos" : "chapters"}/${id}/favorite`, favorite === undefined ? {} : { favorite }),
  confirmArtists: (videoId: string) => post<VideoDto>(`/api/videos/${videoId}/artists/confirm`),
  removeArtist: (videoId: string, artistId: string) => send<VideoDto>("DELETE", `/api/videos/${videoId}/artists/${artistId}`),
  renameArtist: (id: string, name: string) => send<{ id: string; name: string }>("PATCH", `/api/artists/${id}`, { name }),
  merge: (sourceId: string, targetId: string) => post<{ merged: boolean; moved: number }>(`/api/artists/${sourceId}/merge-into/${targetId}`),
};

// ---- a tiny store ----

interface State {
  videos: VideoDto[] | null;
  artists: ArtistDto[] | null;
  error: string | null;
  /** Bumped on every Favorite change so list screens refetch. */
  favVersion: number;
}

let state: State = { videos: null, artists: null, error: null, favVersion: 0 };
const subs = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  subs.forEach((f) => f());
};

export function useStore(): State {
  const [, force] = useState(0);
  const seen = useRef(state);
  seen.current = state;
  useEffect(() => {
    const f = () => force((n) => n + 1);
    subs.add(f);
    // A set() that landed between this render and the effect (the first fetch resolves in ~15 ms,
    // before Preact runs effects) would otherwise never be rendered.
    if (seen.current !== state) f();
    return () => void subs.delete(f);
  }, []);
  return state;
}

export async function loadVideos() {
  try {
    set({ videos: await api.videos(), error: null });
  } catch (e) {
    set({ error: String((e as Error).message ?? e) });
  }
}

/** Puts an edited Video (the server's answer) into the in-memory library so grids and tags agree. */
export function replaceVideo(v: VideoDto) {
  const old = state.videos?.find((x) => x.id === v.id);
  // the Song's cached record lists the Videos performing it: a changed Song pointer changes two of those lists
  if (old && old.songId !== v.songId) for (const id of [old.songId, v.songId]) if (id) forgetSong(id);
  if (state.videos) set({ videos: state.videos.map((x) => (x.id === v.id ? v : x)) });
}

/** Drops a deleted Video from the in-memory library (and from "Now playing" if it was the last one played). */
export function removeVideo(id: string) {
  if (lastPlayed === id) {
    lastPlayed = null;
    try {
      sessionStorage.removeItem("tuva.lastPlayed");
    } catch {}
  }
  set({ videos: state.videos?.filter((x) => x.id !== id) ?? null, favVersion: state.favVersion + 1 });
}

export async function loadArtists() {
  try {
    set({ artists: await api.artists() });
  } catch (e) {
    set({ error: String((e as Error).message ?? e) });
  }
}

export const reloadAll = () => Promise.all([loadVideos(), loadArtists()]);

/** Favorites changed in bulk (Import Favorites): reload the library's stars and have the list screens refetch. */
export function favoritesChanged() {
  void loadVideos();
  set({ favVersion: state.favVersion + 1 });
}

/** Toggles a Favorite everywhere: optimistic in the in-memory library, then the server's answer. */
export async function toggleFavorite(kind: "video" | "chapter", id: string) {
  const setFav = (favoritedAt: string | null) => {
    if (kind === "video" && state.videos) set({ videos: withFavorite(state.videos, id, favoritedAt) });
  };
  const before = kind === "video" ? (state.videos?.find((v) => v.id === id)?.favoritedAt ?? null) : null;
  setFav(before ? null : new Date().toISOString());
  try {
    const r = await api.setFavorite(kind, id);
    setFav(r.favoritedAt);
    set({ favVersion: state.favVersion + 1 });
  } catch (e) {
    // only this Video's Favorite goes back, against the library as it is now (a poll or a reload may have landed)
    setFav(before);
    set({ error: String((e as Error).message ?? e) });
  }
}


/**
 * After a Sync the Local copy holds other Members' Videos, titles, Artists and Chapters: reload the in-memory library
 * and the Artists, forget the cached Songs, and tell an open Now playing page to re-read its Video. Used once, by App.
 */
export function useReloadAfterSync() {
  const session = useSession();
  const seen = useRef<SyncSeen | null>(null);
  useEffect(() => {
    const step = syncLanded(seen.current, session.recordLoaded, session.lastSyncAt);
    seen.current = step.seen;
    if (!step.reload) return;
    forgetAllSongs();
    void reloadAll();
    const cur = location.pathname.match(PLAY_PATH);
    if (cur) window.dispatchEvent(new CustomEvent(RELOADED_EVENT, { detail: { videoId: cur[1]! } }));
  }, [session.recordLoaded, session.lastSyncAt]);
}

/** Last Video opened in the player, for the "Now playing" tab. */
let lastPlayed: string | null = null;
try {
  const s = sessionStorage.getItem("tuva.lastPlayed");
  if (isUuid(s)) lastPlayed = s;
} catch {}
export const getLastPlayed = () => lastPlayed;
export function setLastPlayed(id: string) {
  lastPlayed = id;
  try {
    sessionStorage.setItem("tuva.lastPlayed", String(id));
  } catch {}
  set({});
}

/** The in-memory library, for code outside components. */
export const currentVideos = () => state.videos;
/** Calls `f` after every store change, outside components. Returns the unsubscribe. */
export const onStoreChange = (f: () => void) => (subs.add(f), () => void subs.delete(f));

/**
 * Plays a random Available Video (the top-bar button and `r`), skipping the one on screen so a repeat always moves.
 * Returns the chosen id, or null when the library has no other Available Video.
 */
export function playRandom(): string | null {
  const cur = location.pathname.match(PLAY_PATH);
  const id = pickRandomVideo(state.videos ?? [], cur ? cur[1]! : null);
  if (id != null) navigate(playHref(id));
  return id;
}
