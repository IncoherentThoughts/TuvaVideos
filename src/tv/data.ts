// The TV UI's way to the Library Server: every fetch and media URL goes through `base` (docs/tv-spec.md 4.1). In the
// shell `window.tuvaTv.base` names the Mac; standalone in a desktop browser it is the page origin.
import type { AudioState } from "../shared/audio"
import { readBusy } from "../shared/liveQuality"
import type { LiveAnswer } from "../shared/playback/ports"
import type { ArtistDto, ChapterDto, FavoriteItem, KeyframeStatusDto, SearchResponse, SongDto, SongListDto, VideoDto } from "../shared/types"

/** A Video sent from a Mac to play now; `startS` null: its Resume position. */
export interface TvPlay {
  videoId: string
  startS: number | null
}

export interface TuvaTvShell {
  base: string
  keys?: unknown
  exit: () => void
  restart: () => void
  /** The UI has drawn its first screen: the shell takes its "Starting…" screen down (older shells lack it). */
  ready?: () => void
  /** The server the UI runs from (shells from #245 on; older shells lack it and the side pane hides Server). */
  server?: ShellServer | null
  /** A fresh sweep for the side pane's Server list. */
  servers?: () => Promise<(ShellServer & { current: boolean })[]>
  /** Switch by hand: the shell reloads and loads the UI from that server. Write Resume first. */
  switchTo?: (address: string) => void
  /** The shell's connection chooser (every server it finds, Type an address, Look again): the shell reloads into it. */
  connections?: () => void
}

export interface ShellServer {
  address: string
  name: string
  home: boolean
}

declare global {
  interface Window {
    tuvaTv?: TuvaTvShell
  }
}

export const shell = (): TuvaTvShell | undefined => (typeof window !== "undefined" ? window.tuvaTv : undefined)

/** The Google TV app: its WebView carries the `window.TuvaAndroid` bridge (tv/android/). */
export const isGoogleTv = (): boolean => typeof window !== "undefined" && "TuvaAndroid" in window

/**
 * The `crossOrigin` of the Player's <video>. On Google TV the page is `file://`, so a Copy is another site's media and
 * Web Audio (the saved Audio settings) plays silence without CORS; the Library Server allows the shell's `null` Origin.
 * Samsung and LG are left as they are.
 */
export const mediaCors = (): "anonymous" | undefined => (isGoogleTv() ? "anonymous" : undefined)

/** No trailing slash. */
export const base = (): string => (shell()?.base ?? (typeof location !== "undefined" ? location.origin : "")).replace(/\/+$/, "")

/** A server-relative path (`/thumbs/1/poster.webp`, `/copy/2`) as a URL the TV can load. */
export const url = (path: string): string => (/^https?:\/\//.test(path) ? path : base() + path)

export class ApiError extends Error {
  constructor(public status: number, path: string) {
    super(`${status} ${path}`)
  }
}

/** The `error` of a 403's JSON body, null when it has none. */
async function refusal(r: Response): Promise<string | null> {
  try {
    const b = (await r.json()) as { error?: unknown }
    return typeof b?.error === "string" ? b.error : null
  } catch {
    return null
  }
}

/**
 * A 403 reloads the whole app (the shell looks for the Mac and the access prompt again) only when it says this TV is
 * not approved, and a second ask (`HEAD /api/videos`) is refused too. Any other 403, or one the second ask does not repeat, fails just this request:
 * reloading drops the Player and the screen the TV was on.
 */
export async function shouldRestart(first: Response, recheck: () => Promise<Response>): Promise<boolean> {
  if ((await refusal(first)) !== "approve") return false
  try {
    // a HEAD (the recheck carries no body): the approval is checked before anything else, so 403 is still "approve"
    return (await recheck()).status === 403
  } catch {
    return false // the server did not answer: an outage, not a lost approval
  }
}

let restarting = false
async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  // No custom header: the UI runs on the packaged shell's origin, and a header would turn every read into a preflight.
  const r = await fetch(url(path), { signal })
  if (r.status === 403 && !restarting && (await shouldRestart(r, () => fetch(url("/api/videos"), { method: "HEAD" })))) {
    restarting = true
    shell()?.restart() // not approved (any more): the shell looks again
  }
  if (!r.ok) throw new ApiError(r.status, path)
  return (await r.json()) as T
}

/** A Live stream's playlist asked for: made, busy (503, who holds the streams), or refused with the server's reason (home-server-spec 7.2). */
async function liveAnswer(path: string): Promise<LiveAnswer> {
  const r = await fetch(url(path)).catch(() => null)
  const body = r && !r.ok ? await r.json().catch(() => null) : null
  void (r?.ok ? r.body?.cancel() : null)
  const holders = r ? readBusy(r.status, body) : null
  if (holders) return { status: "busy", holders }
  if (!r?.ok) return { status: "refused", reason: (body as { error?: string } | null)?.error ?? "no answer" }
  return { status: "ok" }
}

export const api = {
  liveAnswer,
  /** Send to TV (tv-spec 12): held by the server until a Video is sent, at most 25 s. */
  next: (signal: AbortSignal) => get<{ play: TvPlay | null }>("/api/tv/next", signal),
  health: () => get<{ drive?: "mounted" | "unmounted"; name?: string }>("/api/health"),
  videos: () => get<VideoDto[]>("/api/videos"),
  artists: () => get<ArtistDto[]>("/api/artists"),
  songs: () => get<SongListDto[]>("/api/songs"),
  favorites: () => get<FavoriteItem[]>("/api/favorites"),
  song: (id: string) => get<SongDto>(`/api/songs/${encodeURIComponent(id)}`),
  video: (id: string) => get<VideoDto>(`/api/videos/${id}`),
  chapters: (id: string) => get<ChapterDto[]>(`/api/videos/${id}/chapters`),
  keyframes: (copyId: number) => get<KeyframeStatusDto>(`/api/copies/${copyId}/keyframes`),
  audio: (id: string) => get<{ state: AudioState | null }>(`/api/videos/${id}/audio`),
  search: (q: string, signal?: AbortSignal, limit = 20) => get<SearchResponse>(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`, signal),
}

export function exitApp(): boolean {
  const s = shell()
  if (!s) return false // a desktop browser has nothing to exit
  s.exit()
  return true
}

/**
 * The two writes the TV makes (docs/tv-spec.md 2.5). Fire and forget, `keepalive` so leaving the Player still sends
 * them; `text/plain` keeps the request "simple" (no preflight from the shell's origin), the server reads the body as
 * JSON whatever the content type.
 */
const inFlight = new Set<Promise<unknown>>()
function post(path: string, body: unknown): void {
  try {
    const p = fetch(url(path), { method: "POST", headers: { "content-type": "text/plain" }, body: body === undefined ? undefined : JSON.stringify(body), keepalive: true }).catch(() => {})
    inFlight.add(p)
    void p.finally(() => inFlight.delete(p))
  } catch {
    /* a write that cannot be sent is lost; Resume is rewritten every 5 s */
  }
}
export const writes = {
  resume: (videoId: string, resumeS: number, copyId: number | null) => post(`/api/videos/${videoId}/resume`, { resumeS, copyId }),
  view: (videoId: string) => post(`/api/videos/${videoId}/view`, undefined),
  /** Resolves once the writes sent so far have been answered (at most `capMs`): a re-read after them sees them (TV-6). */
  settled: (capMs = 2000): Promise<void> =>
    Promise.race([Promise.all([...inFlight]), new Promise<void>((r) => setTimeout(r, capMs))]).then(() => {}),
}
