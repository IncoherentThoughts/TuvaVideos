// Send to TV, this Mac's side (docs/tv-spec.md 12): the localhost routes `/api/send-to-tv`. This Mac's own connected TVs
// come from its Library Server; those of its Home Server through that server's `/api/tvs`, so the browser never talks to
// the other machine.
import { companionHeaders } from "./companion";
import type { Db } from "./db";
import type { HomeServerTarget } from "./homeApprovals";
import { localIdentities } from "./homeVideos";
import { computerName } from "./libraryServerHealth";
import type { TvServer } from "./tv";
import type { TvPlay } from "./tvSend";
import { matchHome, type Identity } from "../shared/homeIndex";
import type { SendToTvDto, SendTvDto } from "../shared/types";

/** An unreachable Home Server must not hold up the list. */
const LIST_TIMEOUT_MS = 2_000;
const SEND_TIMEOUT_MS = 4_000;

export type SendResult = { ok: true; name: string } | { ok: false; status: number; error: string };

interface Found {
  ip: string;
  model: string | null;
}

/** "Samsung TV", "LG TV", "Google TV" or "TV", from the model the TV's shell sends (`X-Tuva-TV`). */
export function tvShortName(model: string | null): string {
  const m = model ?? "";
  if (m.startsWith("Google TV")) return "Google TV";
  if (/web[0o]s|^LG\b/i.test(m)) return "LG TV";
  // Tizen's user agent, or the bare model code its `productinfo` gives (MRN85R85HAFXZA, QN65Q80CAFXZA)
  if (/tizen|samsung/i.test(m) || /^[A-Z]{2,4}\d{2}[A-Z0-9]{4,}$/.test(m)) return "Samsung TV";
  return "TV";
}

/** The TVs as the menu names them: the last number of the address only when two would read the same. */
export function nameTvs(list: readonly (Found & { server: "here" | "home"; serverName: string })[]): SendTvDto[] {
  const names = list.map((t) => tvShortName(t.model));
  return list.map((t, i) => {
    const twin = names.filter((n) => n === names[i]).length > 1;
    return { id: `${t.server}:${t.ip}`, name: twin ? `${names[i]} ${t.ip.split(/[.:]/).pop()}` : names[i]!, server: t.server, serverName: t.serverName };
  });
}

/**
 * The Home Server's id of one of this Mac's Videos, by the stored index's matching (home-server-spec §5.1): the same
 * `id`, else `youtube_id`, else `content_hash`. A `home_video` row keeps its id. Null when the Home Server has none.
 */
export function homeVideoId(db: Db, videoId: string): string | null {
  if (db.query("SELECT 1 FROM home_video WHERE id = ?").get(videoId)) return videoId;
  const remote = (db.query("SELECT video_id, youtube_id, content_hash FROM home_copy GROUP BY video_id").all() as { video_id: string; youtube_id: string | null; content_hash: string | null }[]).map(
    (r): Identity => ({ id: r.video_id, youtubeId: r.youtube_id, contentHash: r.content_hash }),
  );
  for (const [theirs, ours] of matchHome(localIdentities(db), remote)) if (ours === videoId) return theirs;
  return null;
}

export class SendToTv {
  /** The Home Server's TVs as last listed, so a send to one of this Mac's TVs does not wait for it. */
  private home: { server: string; tvs: Found[] } | null = null;

  constructor(private deps: { db: Db; tv: TvServer; target: HomeServerTarget; fetch?: typeof fetch }) {}

  private async askHome(base: string): Promise<{ server: string; tvs: Found[] } | null> {
    try {
      const r = await (this.deps.fetch ?? fetch)(`${base}/api/tvs`, { headers: companionHeaders(), signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      const b = r.ok ? ((await r.json()) as { server?: unknown; tvs?: unknown }) : null;
      if (!b || typeof b.server !== "string" || !Array.isArray(b.tvs)) return null;
      const tvs = (b.tvs as Found[]).filter((t) => t && typeof t.ip === "string").map((t) => ({ ip: t.ip, model: typeof t.model === "string" ? t.model : null }));
      return { server: b.server, tvs };
    } catch {
      return null;
    }
  }

  private named(): SendTvDto[] {
    const here = computerName();
    return nameTvs([
      ...this.deps.tv.connectedTvs().map((t) => ({ ...t, server: "here" as const, serverName: here })),
      ...(this.home?.tvs ?? []).map((t) => ({ ...t, server: "home" as const, serverName: this.home!.server })),
    ]);
  }

  async list(): Promise<SendToTvDto> {
    const base = this.deps.target();
    this.home = base ? await this.askHome(base) : null;
    return { tvs: this.named() };
  }

  private known(videoId: string): boolean {
    return !!this.deps.db.query("SELECT 1 FROM video_full WHERE id = ?1 UNION ALL SELECT 1 FROM home_video WHERE id = ?1").get(videoId);
  }

  async send(id: string, play: TvPlay): Promise<SendResult> {
    if (!this.known(play.videoId)) return { ok: false, status: 404, error: "No such Video" };
    const gone: SendResult = { ok: false, status: 409, error: "That TV is no longer connected" };
    const at = id.indexOf(":");
    const server = id.slice(0, at);
    const ip = id.slice(at + 1);
    if (server !== "here" && server !== "home") return gone;
    const base = server === "home" ? this.deps.target() : null;
    if (server === "home" && !base) return gone;
    if (server === "home" && !this.home?.tvs.some((t) => t.ip === ip)) await this.list();
    const name = this.named().find((t) => t.id === id)?.name ?? "TV";
    if (server === "here") {
      const r = this.deps.tv.play(ip, play);
      if (r.ok) return { ok: true, name };
      // known here only from the Home Server's index: not an unknown Video, just not on this Mac
      return r.status === 404 ? { ok: false, status: 409, error: `This Video is not on ${computerName()}` } : r;
    }
    const theirs = homeVideoId(this.deps.db, play.videoId);
    const serverName = this.home?.server ?? "The Home Server";
    const notThere: SendResult = { ok: false, status: 409, error: `${serverName} does not have this Video` };
    if (!theirs) return notThere;
    try {
      const r = await (this.deps.fetch ?? fetch)(`${base}/api/tvs/${encodeURIComponent(ip)}/play`, {
        method: "POST",
        headers: companionHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ videoId: theirs, startS: play.startS }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (r.ok) return { ok: true, name };
      if (r.status === 404) return notThere;
      const error = ((await r.json().catch(() => null)) as { error?: unknown } | null)?.error;
      return { ok: false, status: 409, error: r.status === 409 && typeof error === "string" ? error : `${serverName} refused (${r.status})` };
    } catch {
      return { ok: false, status: 409, error: `${serverName} did not answer` };
    }
  }
}
