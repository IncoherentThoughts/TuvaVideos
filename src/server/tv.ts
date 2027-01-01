// The Library Server (docs/tv-spec.md 2, ADR 0004): a second `Bun.serve` in this process on all IPv4 interfaces, started
// and stopped from the browser's TV button, off at every launch. Every request is checked against the Approved TVs by
// source IP; the routes are a fixed list (tvRoutes.ts) that reuses the localhost handler.
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { companionName } from "./companion";
import type { Config } from "./config";
import type { Db } from "./db";
import { log } from "./log";
import { FRAME_HEADERS } from "./localOnly";
import { markMacRequest, markTvRequest, withTvProfile } from "./tvRequest";
import { excludeNotHere, matchTvRoute, notHereVideoIds, stripPaths, tvListOf } from "./tvRoutes";
import type { TvBundle } from "./web";
import type { LiveStreams } from "./live/streams";
import { parseTvPlay, TvSends, type TvPlay, type TvSendTimes } from "./tvSend";
import type { ApprovedDeviceDto, PendingDeviceDto, TvStateDto } from "../shared/types";
import { profileForModel, TV_PROFILE, type PlaybackProfile } from "../shared/playbackProfile";
import { appVersion, computerName, healthBody, LIBRARY_SERVER_NAME } from "./libraryServerHealth";
import type { Roots } from "./roots";
import { isTailscaleAddress, type TailscaleCheck } from "./tailscale";
import type { RemoteApprovalsDto } from "../shared/types";

type Handler = (req: Request) => Promise<Response>;

/** An Approved TV that made a request this recently is "talking" (spec 2.4). */
export const ACTIVE_WINDOW_MS = 60_000;
/** `last_seen_at` is written at most this often per TV. */
const SEEN_WRITE_MS = 5_000;

export type { ApprovedDeviceDto, TvStateDto };

/** Smaller answers are not worth compressing. */
const GZIP_MIN_BYTES = 1024;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** `::ffff:192.168.4.56` -> `192.168.4.56`. */
export const normalizeIp = (a: string): string => a.replace(/^::ffff:/i, "");

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) out.push(i.address);
  }
  return out;
}

/**
 * This machine's own addresses: loopback and its LAN IPs. A request from one is a page in a browser on this Mac, never
 * a TV, so it is never approved (docs/audit/01-security.md SEC-1) unless `TUVA_TV_LOOPBACK=1` (Config.tvLoopback).
 */
export function isOwnAddress(ip: string, lan: readonly string[] = lanAddresses()): boolean {
  ip = normalizeIp(ip.trim()).toLowerCase();
  return /^127\./.test(ip) || ip === "::1" || ip === "0.0.0.0" || ip === "::" || ip === "localhost" || lan.includes(ip);
}

/**
 * The Origins the TV app sends: none (Tizen, whose `<access origin="*">` skips CORS) or the LG shell's `file://`
 * page, which browsers send as `null`. Only these get CORS headers (SEC-4); an http(s) Origin is never reflected.
 * `devLoopback` (`TUVA_TV_LOOPBACK=1`) adds a page on this machine's loopback, the shell served for desktop testing
 * (tv/shell/README.md).
 */
export const tvCorsOrigin = (origin: string | null, devLoopback = false): boolean =>
  origin == null || origin === "null" || origin.startsWith("file://") || (devLoopback && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin));

/** The Origin of the LG and Google TV shells' `file://` page. For TVs only (tv-spec §2.3). */
const isTvPageOrigin = (origin: string | null): boolean => origin === "null" || !!origin?.startsWith("file://");

/**
 * Why the TV listener refuses a request before its IP is checked, or null. A Host that is a name rather than an
 * address is a DNS-rebinding page (the TV and its shell use the Mac's IP); an http(s) Origin other than the listener's
 * own (the desktop page at `/`) is another site's page in a browser at an Approved IP.
 */
export function tvRequestError(req: Request, devLoopback = false): string | null {
  const host = req.headers.get("host");
  let own: string | null = null;
  if (host != null) {
    let hostname: string;
    try {
      const u = new URL(`http://${host}`);
      hostname = u.hostname;
      own = u.origin;
    } catch {
      return "bad Host header";
    }
    // a MagicDNS name, full (`mini.tailnet.ts.net`) or short (`mini`), is how Macs reach the Home Server (home-server-spec
    // §3.1, §4.1). A rebinding page needs a public name it controls, so a single label carries no risk.
    if (hostname !== "localhost" && !/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) && !/^\[[0-9a-f:.]+\]$/i.test(hostname) && !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i.test(hostname) && !/^[a-z0-9-]+$/i.test(hostname))
      return "Host is not an address of this machine";
  }
  const origin = req.headers.get("origin");
  if (tvCorsOrigin(origin, devLoopback)) return null;
  let o: string | null = null;
  try {
    o = new URL(origin!).origin;
  } catch {
    // not a URL
  }
  return o != null && o === own ? null : "Origin is not the TV app";
}

const refusal = (error: string) => new Response(JSON.stringify({ error }), { status: 403, headers: { "content-type": "application/json", "cache-control": "no-store", vary: "origin" } });

/** A device waiting for Allow: a TV's model, or `mac`, the computer name its companion sent. */
interface Pending {
  model: string | null;
  mac: string | null;
}

interface Activity {
  ip: string;
  model: string | null;
  at: number;
  title: string | null;
}

export class TvServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private handler: Handler | null = null;
  private bundle: Pick<TvBundle, "serve"> | null = null;
  private pending = new Map<string, Pending>();
  private denied = new Set<string>();
  private seenWritten = new Map<string, number>();
  /** The last request from each address, and the last logged refusal per address and reason (`trace`). */
  private lastAt = new Map<string, number>();
  private refusedLogged = new Map<string, { at: number; more: number }>();
  private activity: Activity | null = null;
  private stopHooks: (() => void)[] = [];
  private live: Pick<LiveStreams, "serve"> | null = null;
  private startHooks: (() => void)[] = [];
  private sends: TvSends;

  constructor(
    private deps: {
      cfg: Pick<Config, "tvPort" | "passive" | "webDir" | "tvLoopback">;
      db: Db;
      /** For health's `drive`: no Roots means "unmounted". */
      roots?: Pick<Roots, "list" | "isAvailable">;
      /** Health's `home`: true on the Home Server ("This Mac is the Home Server", home-server-spec §4.1). */
      home?: () => boolean;
      /** Tailscale devices on sight (home-server-spec §3.1); absent, every device goes through the Allow prompt. */
      tailscale?: Pick<TailscaleCheck, "check">;
      /** Also look up loopback and this Mac's LAN addresses (needs `tvLoopback`): a stubbed CLI between two test machines. */
      tailscaleOwn?: boolean;
      /** Send to TV's timings, shortened by tests. */
      sendTimes?: Partial<TvSendTimes>;
    },
  ) {
    this.sends = new TvSends(deps.sendTimes);
  }

  /** An address that may be approved and served: not this machine's own (unless `tvLoopback`). */
  private mayBeTv(ip: string): boolean {
    return ip !== "" && (!!this.deps.cfg.tvLoopback || !isOwnAddress(ip));
  }

  setHandler(h: Handler) {
    this.handler = h;
  }

  /** The built TV UI (`/tv.js`, `/tv.css`); without one the Library Server serves empty files. */
  setBundle(b: Pick<TvBundle, "serve">) {
    this.bundle = b;
  }

  /** The Live streams (`/live/...`, home-server-spec 7); without them that route answers 404. */
  setLive(l: Pick<LiveStreams, "serve">) {
    this.live = l;
  }

  /** Called on every hard stop; the Live streams register their ffmpeg kill here. */
  onStop(fn: () => void) {
    this.stopHooks.push(fn);
  }

  /** Called after the listener is up (keep-awake, #238). */
  onStart(fn: () => void) {
    this.startHooks.push(fn);
  }

  get on(): boolean {
    return this.server != null;
  }

  get port(): number | null {
    return this.server?.port ?? null;
  }

  start(): { ok: true } | { ok: false; status: number; error: string } {
    if (this.deps.cfg.passive) return { ok: false, status: 409, error: "a passive server never starts the Library Server" };
    if (this.server) return { ok: true };
    if (!this.handler) return { ok: false, status: 500, error: "no handler" };
    this.denied.clear(); // Deny lasts until the next turn-on
    this.pending.clear();
    try {
      this.server = Bun.serve({
        port: this.deps.cfg.tvPort,
        hostname: "0.0.0.0",
        idleTimeout: 120,
        fetch: (req, server) => this.fetch(req, normalizeIp(server.requestIP(req)?.address ?? "")),
      });
    } catch (e) {
      return { ok: false, status: 500, error: `could not listen on port ${this.deps.cfg.tvPort}: ${String((e as Error).message ?? e)}` };
    }
    const addrs = lanAddresses();
    log(`Library Server on, port ${this.server.port}, addresses ${addrs.length ? addrs.map((a) => `http://${a}:${this.server!.port}`).join(" ") : "(none)"}`);
    for (const fn of this.startHooks) {
      try {
        fn();
      } catch (e) {
        log("Library Server start hook failed", String(e));
      }
    }
    return { ok: true };
  }

  /** A hard stop: the listener closes and every open stream is cut. */
  stop() {
    if (!this.server) return;
    this.sends.clear(); // answers the held polls, so none is left waiting
    this.server.stop(true);
    this.server = null;
    this.pending.clear();
    this.lastAt.clear();
    this.refusedLogged.clear();
    this.activity = null;
    for (const fn of this.stopHooks) {
      try {
        fn();
      } catch (e) {
        log("Library Server stop hook failed", String(e));
      }
    }
    log("Library Server off");
  }

  // ---- the allowlist ----

  approved(): ApprovedDeviceDto[] {
    type Row = { ip: string; kind: "tv" | "mac"; name: string | null; model: string | null; via: "tailscale" | "click"; approved_at: string; last_seen_at: string | null };
    return (this.deps.db.query("SELECT ip, kind, name, model, via, approved_at, last_seen_at FROM approved_device ORDER BY approved_at, ip").all() as Row[]).map((r) => ({
      ip: r.ip,
      kind: r.kind,
      name: r.name,
      model: r.model,
      via: r.via,
      approvedAt: r.approved_at,
      lastSeenAt: r.last_seen_at,
    }));
  }

  /** `GET /api/health` (spec §2.1). */
  health() {
    const { roots, home } = this.deps;
    return healthBody({ name: computerName(), home: home?.() ?? false, rootsMounted: roots ? roots.list().map((r) => roots.isAvailable(r.id)) : [], version: appVersion() });
  }

  private isApproved(ip: string): boolean {
    // a row for this machine's own address (stored before SEC-1, or under TUVA_TV_LOOPBACK) is listed, not served
    return this.mayBeTv(ip) && this.deps.db.query("SELECT 1 FROM approved_device WHERE ip = ?").get(ip) != null;
  }

  private kindOf(ip: string): "tv" | "mac" | null {
    if (!this.mayBeTv(ip)) return null;
    return (this.deps.db.query("SELECT kind FROM approved_device WHERE ip = ?").get(ip) as { kind: "tv" | "mac" } | null)?.kind ?? null;
  }

  /**
   * The Playback profile of the device at `ip`: by its stored model (the TV UI's own requests carry no `X-Tuva-TV`,
   * only the shell's discovery does), else by the header. A Mac is always TV_PROFILE (its browser branch decides).
   */
  private profileOf(ip: string, header: string | null): PlaybackProfile {
    const row = this.deps.db.query("SELECT kind, model FROM approved_device WHERE ip = ?").get(ip) as { kind: "tv" | "mac"; model: string | null } | null;
    return row?.kind === "mac" ? TV_PROFILE : profileForModel(row?.model ?? header);
  }

  /**
   * §3.1: what Tailscale says of a device of this Mac's own Tailscale user, else null. With `tailscaleOwn` under
   * `TUVA_TV_LOOPBACK=1` (smoke runs with a stubbed CLI only) loopback and this Mac's LAN addresses are looked up too,
   * so the stub can stand in for the tailnet between two test machines on one Mac.
   */
  private async onSight(ip: string) {
    const { tailscale: ts, tailscaleOwn, cfg } = this.deps;
    if (!ts || !this.mayBeTv(ip) || !(isTailscaleAddress(ip) || (tailscaleOwn && cfg.tvLoopback && isOwnAddress(ip)))) return null;
    const d = await ts.check(ip);
    return d.approve ? d : null;
  }

  /** A Tailscale device of the same user becomes an Approved device on sight (`via = 'tailscale'`). */
  private async approveOnSight(ip: string, tvPage: boolean): Promise<boolean> {
    const d = await this.onSight(ip);
    if (!d || (tvPage && d.kind === "mac")) return false;
    this.deps.db
      .query("INSERT INTO approved_device (ip, kind, name, model, via, tailscale_login, approved_at, last_seen_at) VALUES (?, ?, ?, NULL, 'tailscale', ?, ?, NULL) ON CONFLICT(ip) DO NOTHING")
      .run(ip, d.kind, d.name, d.login, new Date().toISOString());
    this.pending.delete(ip);
    return true;
  }

  /** A Mac, or one that would become one on sight. */
  private async isMac(ip: string): Promise<boolean> {
    const kind = this.kindOf(ip);
    return kind ? kind === "mac" : (await this.onSight(ip))?.kind === "mac";
  }

  /**
   * A companion asks from an address approved as a TV. Tailscale's word makes it a Mac at once; else it waits for a new
   * Allow, and keeps its TV rights meanwhile.
   */
  private async askForMac(ip: string, mac: string) {
    const d = await this.onSight(ip);
    if (d?.kind === "mac") {
      this.deps.db.query("UPDATE approved_device SET kind = 'mac', name = ?, via = 'tailscale', tailscale_login = ? WHERE ip = ?").run(d.name, d.login, ip);
      this.pending.delete(ip);
    } else if (!this.denied.has(ip)) this.pending.set(ip, { model: null, mac });
  }

  private pendingList(): PendingDeviceDto[] {
    return [...this.pending].map(([ip, { model, mac }]) => (mac == null ? { ip, model } : { ip, model, mac }));
  }

  /** `GET /api/approvals` (§3.2): what an Approved Mac shows as "Allow TV at ‹IP› on ‹name›?". */
  remoteApprovals(): RemoteApprovalsDto {
    return { server: computerName(), pending: this.pendingList() };
  }

  /**
   * Allow grants what the prompt showed: a Mac only when `shownMac` says it showed one and the entry still is one. An
   * entry that turned into a Mac since (or a caller that does not say) is let in as a TV, and the Mac stays waiting.
   * False, and nothing stored, for an empty address or this machine's own (`isOwnAddress`).
   */
  approve(ip: string, shownMac = false): boolean {
    ip = normalizeIp(ip.trim());
    if (!this.mayBeTv(ip)) return false;
    const { model = null, mac: waiting = null } = this.pending.get(ip) ?? {};
    const mac = shownMac ? waiting : null;
    const now = new Date().toISOString();
    // an Allow for a Mac also turns a TV's row into a Mac's; an Allow for a TV never changes the kind
    const asMac = mac == null ? "" : ", kind = 'mac', name = excluded.name, via = 'click'";
    this.deps.db
      .query(`INSERT INTO approved_device (ip, kind, name, model, via, approved_at, last_seen_at) VALUES (?, ?, ?, ?, 'click', ?, NULL) ON CONFLICT(ip) DO UPDATE SET model = COALESCE(excluded.model, model)${asMac}`)
      .run(ip, mac == null ? "tv" : "mac", mac, model, now);
    if (mac != null || waiting == null) this.pending.delete(ip);
    this.denied.delete(ip);
    return true;
  }

  deny(ip: string) {
    ip = normalizeIp(ip.trim());
    this.pending.delete(ip);
    if (ip) this.denied.add(ip);
  }

  /** Remove puts the TV's next request back through the prompt. */
  remove(ip: string): boolean {
    ip = normalizeIp(ip.trim());
    const r = this.deps.db.query("DELETE FROM approved_device WHERE ip = ?").run(ip);
    this.denied.delete(ip);
    this.seenWritten.delete(ip);
    this.sends.release(ip);
    if (this.activity?.ip === ip) this.activity = null;
    return r.changes > 0;
  }

  state(): TvStateDto {
    const approved = this.approved();
    const a = this.activity;
    const playing = this.on && a && Date.now() - a.at <= ACTIVE_WINDOW_MS && approved.some((t) => t.ip === a.ip) ? { ip: a.ip, model: approved.find((t) => t.ip === a.ip)?.model ?? a.model, title: a.title } : null;
    return {
      available: !this.deps.cfg.passive,
      on: this.on,
      port: this.port,
      addresses: lanAddresses(),
      pending: this.pendingList(),
      approved,
      playing,
    };
  }

  // ---- Send to TV (tv-spec 12) ----

  /** The Approved TVs whose TV app holds `/api/tv/next` open, or did a moment ago. */
  connectedTvs(): { ip: string; model: string | null }[] {
    if (!this.server) return [];
    return this.approved()
      .filter((d) => d.kind === "tv" && this.mayBeTv(d.ip) && this.sends.connected(d.ip))
      .map((d) => ({ ip: d.ip, model: d.model }));
  }

  /** Play a Video on the connected TV at `ip` now; 404 unknown Video, 409 TV gone or nothing here to play. */
  play(ip: string, play: TvPlay): { ok: true } | { ok: false; status: number; error: string } {
    const { db, roots } = this.deps;
    ip = normalizeIp(ip.trim());
    if (!db.query("SELECT 1 FROM videos WHERE id = ?").get(play.videoId)) return { ok: false, status: 404, error: "No such Video" };
    const gone = { ok: false as const, status: 409, error: "That TV is no longer connected" };
    if (!this.connectedTvs().some((t) => t.ip === ip)) return gone;
    const here = db.query("SELECT root_id FROM copy WHERE video_id = ? AND missing_since IS NULL").all(play.videoId) as { root_id: number }[];
    if (!here.some((c) => roots?.isAvailable(c.root_id) ?? true)) {
      return { ok: false, status: 409, error: here.length ? `The drive with this Video is not connected to ${computerName()}` : `This Video is not on ${computerName()}` };
    }
    if (!this.sends.send(ip, play)) return gone;
    log(`Library Server: play ${play.videoId} on the TV at ${ip}`);
    return { ok: true };
  }

  /** `GET /api/tvs` and `POST /api/tvs/:ip/play`, for Approved Macs whose Home Server this is. */
  private async macTvs(req: Request, path: string): Promise<Response> {
    if (req.method !== "POST") return json({ server: computerName(), tvs: this.connectedTvs() });
    const body = parseTvPlay(await req.json().catch(() => null));
    if (!body) return json({ error: "videoId and startS (null or seconds) are required" }, 400);
    let ip: string;
    try {
      ip = decodeURIComponent(path.slice("/api/tvs/".length, -"/play".length));
    } catch {
      return json({ error: "bad address" }, 400);
    }
    const r = this.play(ip, body);
    return r.ok ? json({ ok: true }) : json({ error: r.error }, r.status);
  }

  // ---- requests ----

  /**
   * The request log a TV reload is read from: every 403 the TV gets (path and reason), and every `/tv.js` load, which
   * is the TV app starting or reloading, with how long that address had been quiet. A refusal repeated within a minute
   * is counted, not logged again (an unapproved TV asks every few seconds).
   */
  private trace(ip: string, req: Request, status: number, reason: string | null) {
    const now = Date.now();
    const path = new URL(req.url).pathname;
    // Send to TV's poll asks all the time: it must not hide how long the TV app had been quiet
    if (path === "/api/tv/next" && status !== 403) return;
    const quietS = this.lastAt.has(ip) ? Math.round((now - this.lastAt.get(ip)!) / 1000) : null;
    this.lastAt.set(ip, now);
    if (status === 403) {
      const key = `${ip} ${reason}`;
      const prev = this.refusedLogged.get(key);
      if (prev && now - prev.at < 60_000) {
        prev.more++;
        return;
      }
      this.refusedLogged.set(key, { at: now, more: 0 });
      log(`TV ${ip || "?"}: 403 ${req.method} ${path} (${reason})${prev?.more ? `, ${prev.more} more since the last line` : ""}`);
    } else if (path === "/tv.js" && req.method === "GET") {
      log(`TV ${ip || "?"}: loaded the TV app (/tv.js)${quietS == null ? ", first request since the Library Server came on" : `, ${quietS} s after its previous request`}`);
    }
  }

  private touch(ip: string, model: string | null, path: string) {
    const now = Date.now();
    const db = this.deps.db;
    if (now - (this.seenWritten.get(ip) ?? 0) >= SEEN_WRITE_MS) {
      db.query("UPDATE approved_device SET last_seen_at = ?, model = COALESCE(?, model) WHERE ip = ?").run(new Date(now).toISOString(), model, ip);
      this.seenWritten.set(ip, now);
    }
    // a changed model is stored at once: the Playback profile of the header-less requests that follow depends on it
    if (model) db.query("UPDATE approved_device SET model = ? WHERE ip = ? AND model IS NOT ?").run(model, ip, model);
    // a Mac asking for the connected TVs (Send to TV) is seen, not "talking", like its approvals poll below
    if (path === "/api/tvs" || path.startsWith("/api/tvs/")) return;
    // a Mac polling its approvals (every 5 s, §3.2) is seen, not "talking": the button keeps its own state
    // the same for its home index fetches (§5.1) and the posters of the Home Server's own Videos (§5.2)
    if (path === "/api/approvals" || path.startsWith("/api/approvals/") || path === "/api/home/index" || path.startsWith("/api/me/") || (path.startsWith("/thumbs/") && this.kindOf(ip) === "mac")) return;
    let title = this.activity?.ip === ip ? this.activity.title : null;
    const m = path.match(/^\/(?:copy|live)\/(\d+)/);
    if (m) title = (db.query("SELECT v.title FROM copy c JOIN videos v ON v.id = c.video_id WHERE c.id = ?").get(Number(m[1])) as { title: string } | null)?.title ?? title;
    this.activity = { ip, model: model ?? (db.query("SELECT model FROM approved_device WHERE ip = ?").get(ip) as { model: string | null } | null)?.model ?? null, at: now, title };
  }

  // CORS for the TV app only (tvCorsOrigin): the LG (webOS) shell runs from file:// (Origin `null`) and sends
  // X-Tuva-TV, so its requests are preflighted; Tizen skips CORS through <access origin="*">. Another site's page gets
  // no CORS headers and a 403 (tvRequestError). Access is still decided by the TV's IP.
  async fetch(req: Request, ip: string): Promise<Response> {
    const dev = !!this.deps.cfg.tvLoopback;
    let refused = tvRequestError(req, dev);
    // the TV shells' Origins are not taken from a Mac
    if (!refused && isTvPageOrigin(req.headers.get("origin")) && (await this.isMac(ip))) refused = "Origin is not allowed from a Mac";
    if (refused) {
      this.trace(ip, req, 403, refused);
      return refusal(refused);
    }
    const cors = tvCorsOrigin(req.headers.get("origin"), dev);
    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          vary: "origin",
          ...(cors
            ? {
                "access-control-allow-origin": "*",
                "access-control-allow-methods": "GET, HEAD, POST",
                "access-control-allow-headers": "x-tuva-tv, content-type, range",
                "access-control-max-age": "600",
              }
            : {}),
        },
      });
    }
    const res = await this.compress(req, ip, await this.respond(req, ip));
    if (res.status === 403) this.trace(ip, req, 403, await res.clone().json().then((b) => String(b?.error ?? "?"), () => "?"));
    else this.trace(ip, req, res.status, null);
    const set = (h: Headers) => {
      h.append("vary", "origin");
      if (!cors) return;
      h.set("access-control-allow-origin", "*");
      h.set("access-control-expose-headers", "content-length, content-range, accept-ranges");
    };
    try {
      set(res.headers);
    } catch {
      // immutable headers (a passed-through fetch Response): copy it
      const copy = new Response(res.body, res);
      set(copy.headers);
      return copy;
    }
    return res;
  }

  /**
   * gzip for the UI's script, stylesheet and JSON: the video list is several MB, seconds on a TV's Wi-Fi. A Mac's
   * requests are left alone (its app passes some answers on), and so is anything already encoded, partial or small.
   */
  private async compress(req: Request, ip: string, res: Response): Promise<Response> {
    if (req.method !== "GET" || res.status !== 200 || res.headers.has("content-encoding") || this.kindOf(ip) === "mac") return res;
    if (!/\bgzip\b/.test(req.headers.get("accept-encoding") ?? "") || !/^(application\/json|text\/(javascript|css))\b/.test(res.headers.get("content-type") ?? "")) return res;
    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    headers.append("vary", "accept-encoding");
    headers.delete("content-length");
    if (body.length < GZIP_MIN_BYTES) return new Response(body, { status: 200, headers });
    headers.set("content-encoding", "gzip");
    return new Response(Bun.gzipSync(body, { level: 4 }), { status: 200, headers });
  }

  private async respond(req: Request, ip: string): Promise<Response> {
    const path = new URL(req.url).pathname;
    const route = matchTvRoute(req.method, path);
    if (!route) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store", "x-tv-route": "unlisted" } });
    const tvPage = isTvPageOrigin(req.headers.get("origin"));
    if (route.kind === "health") {
      // before Allow, a TV shell gets what its discovery reads
      const { app, name, home, ...rest } = this.health();
      return json(tvPage && !this.isApproved(ip) ? { app, name, home } : { app, name, home, ...rest });
    }

    const mac = companionName(req);
    const model = req.headers.get("x-tuva-tv")?.trim().slice(0, 120) || null;
    if (!this.isApproved(ip) && !(await this.approveOnSight(ip, tvPage))) {
      // no prompt for this machine's own address: it could never be approved
      if (this.mayBeTv(ip) && !this.denied.has(ip)) {
        const prev = this.pending.get(ip);
        this.pending.set(ip, { model: model ?? prev?.model ?? null, mac: mac ?? prev?.mac ?? null });
      }
      return json({ error: "approve" }, 403);
    }
    if (mac != null && this.kindOf(ip) === "tv") await this.askForMac(ip, mac);
    // Send to TV's poll is not the TV "talking": an idle TV holds it all day
    if (route.kind !== "tv") this.touch(ip, model, path);

    if (route.kind === "approvals") return this.approvals(req, ip, path);
    // §2.3: the home index is for Approved Macs only
    if (route.kind === "mac" && this.kindOf(ip) !== "mac") return json({ error: "Approved Macs only" }, 403);
    if (route.kind === "tv") {
      if (this.kindOf(ip) !== "tv") return json({ error: "TVs only" }, 403);
      // a HEAD carries no answer, so it must not take the send
      return json({ play: req.method === "HEAD" ? null : await this.sends.poll(ip, req.signal) });
    }
    if (path === "/api/tvs" || path.startsWith("/api/tvs/")) return this.macTvs(req, path);
    if (route.kind === "ui") return this.ui(path);
    const profile = this.profileOf(ip, model);
    if (route.kind === "live") return this.live ? this.live.serve(req, ip, this.activity?.model ?? ip, profile) : json({ error: "Live streams are not set up" }, 404);
    if (!this.handler) return json({ error: "not ready" }, 503);
    markTvRequest(req); // the localhost guard leaves it to this listener's checks; `/copy/:id` serves by the TV Playback profile (spec 3.2)
    if (this.kindOf(ip) === "mac") markMacRequest(req); // home-server-spec §5.4: an Approved Mac gets the browser profile
    const res = await withTvProfile(profile, () => this.handler!(req));
    // §7.6: the video lists leave out Not on this machine Videos (Unmounted ones stay); no answer carries a Copy's
    // absolute file path (SEC-6).
    const list = tvListOf(req.method, path);
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const raw = stripPaths(await res.json());
      const body = list ? excludeNotHere(list, raw, notHereVideoIds(this.deps.db)) : raw;
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      return new Response(req.method === "HEAD" ? null : JSON.stringify(body), { status: res.status, headers });
    }
    return res; // CORS headers (which the poster-colour canvas also needs) are added by fetch()
  }

  /** §2.3, §3.2: pending approvals and Allow / Deny, for Approved Macs only (a TV never approves another). */
  private async approvals(req: Request, ip: string, path: string): Promise<Response> {
    if (this.kindOf(ip) !== "mac") return json({ error: "Approved Macs only" }, 403);
    if (req.method === "POST") {
      const target = normalizeIp(decodeURIComponent(path.slice("/api/approvals/".length)));
      let allow: unknown, shownMac: unknown;
      try {
        ({ allow, mac: shownMac } = (await req.json()) as { allow?: unknown; mac?: unknown });
      } catch {}
      if (typeof allow !== "boolean") return json({ error: "allow (true or false) is required" }, 400);
      if (!this.pending.has(target)) return json({ error: "no such pending approval" }, 404);
      if (allow) {
        if (!this.approve(target, shownMac === true)) return json({ error: "this machine's own address is never a TV" }, 422);
      } else this.deny(target);
      log(`Library Server: ${allow ? "Allow" : "Deny"} for ${target}, from the Mac at ${ip}`);
    }
    return json(this.remoteApprovals());
  }

  /** The TV UI files: the bundle built at start (`TvBundle`), the olchey, and the page that loads them for a desktop browser. */
  private ui(path: string): Response {
    const noStore = { "cache-control": "no-store" };
    if ((path === "/tv.js" || path === "/tv.css") && this.bundle) return this.bundle.serve(path);
    if (path === "/tv.js") return new Response("// TuvaVideos TV UI: not built\n", { headers: { "content-type": "text/javascript; charset=utf-8", ...noStore } });
    if (path === "/tv.css") return new Response("/* TuvaVideos TV UI: not built */\n", { headers: { "content-type": "text/css; charset=utf-8", ...noStore } });
    if (path === "/olchey.svg") return new Response(Bun.file(join(this.deps.cfg.webDir, "olchey.svg")), { headers: { "content-type": "image/svg+xml", "cache-control": "max-age=86400" } });
    // src/tv/fonts (the route allows only [a-z0-9-]+.woff2): the TV may have none of the UI's fonts (LG webOS).
    if (path.startsWith("/fonts/")) {
      const file = join(this.deps.cfg.webDir, "..", "tv", path);
      if (!existsSync(file)) return json({ error: "not found" }, 404);
      return new Response(Bun.file(file), { headers: { "content-type": "font/woff2", "cache-control": "max-age=604800" } });
    }
    // `/`: what a desktop browser opens (http://127.0.0.1:4401/) to run the UI without the shell. On the TV the shell
    // loads /tv.css and /tv.js itself; `#boot` (the server's name and address) is removed by the UI when it starts.
    const addrs = lanAddresses().map((a) => `${a}:${this.port}`);
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>TuvaVideos ${LIBRARY_SERVER_NAME}</title><meta name="viewport" content="width=1920"><link rel="icon" href="/olchey.svg"><link rel="stylesheet" href="/tv.css"></head>
<body><div id="tv"></div><div id="boot" style="position:fixed;inset:0;display:grid;place-items:center;text-align:center;background:#1f1e1d;color:#d9d8d5;font:28px system-ui"><div><img src="/olchey.svg" width="96" height="96" alt=""><h1>TuvaVideos ${LIBRARY_SERVER_NAME}</h1><p>${addrs.length ? addrs.join(" · ") : "no network address"}</p></div></div><script src="/tv.js"></script></body></html>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", ...noStore, ...FRAME_HEADERS } });
  }
}
