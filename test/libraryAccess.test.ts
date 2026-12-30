// Who the Library Server answers (docs/tv-spec.md §2.3, docs/home-server-spec.md §3): a `null` or `file://` Origin is
// for TVs only, and Allow lets a Mac in as a Mac. The tailscale CLI is always stubbed.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanMacName, companionHeaders } from "../src/server/companion";
import { migrate } from "../src/server/db";
import { answerHomeApproval, homeApprovals } from "../src/server/homeApprovals";
import { computerName } from "../src/server/libraryServerHealth";
import { TailscaleCheck } from "../src/server/tailscale";
import { TvServer } from "../src/server/tv";
import { homePromptText } from "../src/web/HomeApprovals";

const FIX = join(import.meta.dir, "fixtures", "tailscale");
const read = (f: string) => JSON.parse(readFileSync(join(FIX, f), "utf8"));
const status = read("status.json");
const same = read("whois-same.json");
const sameTv = { ...same, Node: { ...same.Node, Hostinfo: { OS: "tvOS" } } };

const TAIL_MAC = "100.101.1.2";
const TAIL_TV = "100.101.1.4";
const LAN = "192.168.4.56";
const PAGE_ORIGINS = ["null", "file://"];

function server() {
  const db = new Database(":memory:");
  migrate(db, join(import.meta.dir, "..", "migrations"));
  const answers: Record<string, unknown> = { [TAIL_MAC]: same, [TAIL_TV]: sameTv };
  const tv = new TvServer({ cfg: { tvPort: 0, passive: false, webDir: "" }, db: db as never, tailscale: new TailscaleCheck(async (args) => (args[0] === "status" ? status : (answers[args[2]!] ?? null))) });
  const handled: string[] = [];
  tv.setHandler(async (r) => {
    handled.push(`${r.method} ${new URL(r.url).pathname}`);
    return new Response("[]", { headers: { "content-type": "application/json" } });
  });
  const ask = (ip: string, path: string, headers: Record<string, string> = {}, method = "GET") => tv.fetch(new Request(`http://100.101.1.1:4401${path}`, { method, headers }), ip);
  const rows = () => db.query("SELECT ip, kind, name, via, last_seen_at FROM approved_device ORDER BY ip").all() as { ip: string; kind: string; name: string | null; via: string; last_seen_at: string | null }[];
  return { db, tv, ask, rows, handled, answers };
}

const EVERY_ROUTE: [string, string][] = [
  ["GET", "/api/health"], ["OPTIONS", "/api/videos"], ["GET", "/api/videos"], ["GET", "/"], ["GET", "/tv.js"], ["GET", "/live/1/index.m3u8"],
  ["GET", "/copy/1"], ["POST", "/api/videos/cf5057a0-ea09-4bac-89bc-d5fdead42576/view"], ["GET", "/api/approvals"], ["GET", "/api/home/index"], ["PUT", "/api/me/resume"], ["GET", "/nothing"],
];

async function refusedEverywhere(s: ReturnType<typeof server>, ip: string) {
  for (const origin of PAGE_ORIGINS) {
    for (const [method, path] of EVERY_ROUTE) {
      const r = await s.ask(ip, path, { origin }, method);
      expect([origin, method, path, r.status, r.headers.get("access-control-allow-origin")]).toEqual([origin, method, path, 403, null]);
    }
  }
  expect(s.handled).toEqual([]);
  expect(s.tv.state().pending).toEqual([]);
}

describe("a null or file:// Origin from a Mac", () => {
  test("an Approved Mac: 403 without CORS on every route, and nothing written", async () => {
    const s = server();
    s.db.query("INSERT INTO approved_device (ip, kind, name, via, approved_at) VALUES (?, 'mac', 'laptop', 'click', '2026-12-01T00:00:00Z')").run(LAN);
    await refusedEverywhere(s, LAN);
    expect(s.rows()[0]!.last_seen_at).toBeNull();
    // its companion (no Origin) and the Library Server's own page are served
    expect((await s.ask(LAN, "/api/videos")).status).toBe(200);
    expect((await s.ask(LAN, "/", { host: "100.101.1.1:4401" })).status).toBe(200);
    expect((await s.ask(LAN, "/api/videos/cf5057a0-ea09-4bac-89bc-d5fdead42576/view", { origin: "http://100.101.1.1:4401", host: "100.101.1.1:4401" }, "POST")).status).toBe(200);
  });

  test("a Mac Tailscale would approve on sight: refused the same, and no row", async () => {
    const s = server();
    await refusedEverywhere(s, TAIL_MAC);
    expect(s.rows()).toEqual([]);
  });
});

describe("the TV shells stay allowed", () => {
  // tv/shell/discovery.js: health (no extra header), then HEAD /api/videos with X-Tuva-TV; LG and Google TV are file://
  for (const [shell, origin] of [["Tizen", null], ["LG", "null"], ["Google TV", "file://"]] as const) {
    test(shell, async () => {
      const s = server();
      const h: Record<string, string> = origin ? { origin } : {};
      const cors = "*";
      const health = await s.ask(LAN, "/api/health", h);
      expect([health.status, health.headers.get("access-control-allow-origin")]).toEqual([200, cors]);
      expect(await health.json()).toMatchObject({ app: "TuvaVideos TV Server", name: computerName(), home: false });
      expect((await s.ask(LAN, "/api/videos", { ...h }, "OPTIONS")).status).toBe(204);
      const asked = await s.ask(LAN, "/api/videos", { ...h, "x-tuva-tv": "model" }, "HEAD");
      expect([asked.status, asked.headers.get("access-control-allow-origin")]).toEqual([403, cors]);
      expect(s.tv.state().pending).toEqual([{ ip: LAN, model: "model" }]);
      s.tv.approve(LAN);
      expect(s.rows()[0]).toMatchObject({ kind: "tv", name: null });
      for (const [method, path] of [["HEAD", "/api/videos"], ["GET", "/tv.js"], ["POST", "/api/videos/cf5057a0-ea09-4bac-89bc-d5fdead42576/view"]] as const) expect((await s.ask(LAN, path, h, method)).status).toBe(200);
      expect(await (await s.ask(LAN, "/api/health", h)).json()).toHaveProperty("drive");
    });
  }

  test("a TV OS on Tailscale is approved on sight with a null Origin", async () => {
    const s = server();
    expect((await s.ask(TAIL_TV, "/api/videos", { origin: "null" })).status).toBe(200);
    expect(s.rows()).toMatchObject([{ ip: TAIL_TV, kind: "tv" }]);
  });

  test("before Allow a null Origin reads only the server's mark, name and home flag", async () => {
    const s = server();
    expect(Object.keys(await (await s.ask(LAN, "/api/health", { origin: "null" })).json())).toEqual(["app", "name", "home"]);
    expect(Object.keys(await (await s.ask(LAN, "/api/health")).json())).toEqual(["app", "name", "home", "drive", "version"]);
  });
});

const mac = (name = "Air") => ({ "x-tuva-mac": encodeURIComponent(name) });

describe("Allow lets a Mac in", () => {
  test("a waiting companion is shown as a Mac and stored as one, with its name", async () => {
    const s = server();
    expect((await s.ask(LAN, "/api/home/index", mac("Ada’s Air"))).status).toBe(403);
    await s.ask(LAN, "/api/videos"); // a later request without the header does not turn it back into a TV
    expect(s.tv.remoteApprovals().pending).toEqual([{ ip: LAN, model: null, mac: "Ada’s Air" }]);
    s.tv.approve(LAN, true);
    expect(s.rows()).toMatchObject([{ kind: "mac", name: "Ada’s Air", via: "click" }]);
    expect((await s.ask(LAN, "/api/home/index", mac())).status).toBe(200);
    expect((await s.ask(LAN, "/api/approvals", mac())).status).toBe(200);
  });

  test("a TV's row stays a TV, with its rights, until a new Allow", async () => {
    const s = server();
    s.tv.approve(LAN);
    expect((await s.ask(LAN, "/api/home/index", mac())).status).toBe(403);
    expect((await s.ask(LAN, "/api/videos", mac())).status).toBe(200);
    expect(s.rows()).toMatchObject([{ kind: "tv" }]);
    expect(s.tv.state().pending).toEqual([{ ip: LAN, model: null, mac: "Air" }]);
    s.tv.approve(LAN, true);
    expect(s.rows()).toMatchObject([{ kind: "mac", name: "Air" }]);
    expect((await s.ask(LAN, "/api/home/index", mac())).status).toBe(200);
  });

  test("Deny: the TV rights stay and it does not ask again; a new device stays silenced", async () => {
    const s = server();
    s.tv.approve(LAN);
    await s.ask(LAN, "/api/approvals", mac());
    s.tv.deny(LAN);
    expect((await s.ask(LAN, "/api/videos", mac())).status).toBe(200);
    expect(s.tv.state().pending).toEqual([]);
    expect(s.rows()).toMatchObject([{ kind: "tv" }]);
    s.tv.deny("192.168.4.57");
    expect((await s.ask("192.168.4.57", "/api/home/index", mac())).status).toBe(403);
    expect(s.tv.state().pending).toEqual([]);
  });

  test("the same Tailscale user turns a TV's row into a Mac's without a prompt", async () => {
    const s = server();
    s.tv.approve(TAIL_MAC);
    expect((await s.ask(TAIL_MAC, "/api/home/index", mac())).status).toBe(200);
    expect(s.rows()).toMatchObject([{ kind: "mac", name: "MacBook Pro", via: "tailscale" }]);
    expect(s.tv.state().pending).toEqual([]);
  });

  test("Allow of a prompt that showed a TV stores a TV, and the Mac is asked for by name", async () => {
    for (const shown of [false, undefined]) {
      const s = server();
      await s.ask(LAN, "/api/videos");
      await s.ask(LAN, "/api/home/index", mac()); // turned into a Mac after the prompt was drawn
      s.tv.approve(LAN, shown);
      expect(s.rows()).toMatchObject([{ kind: "tv", name: null }]);
      expect((await s.ask(LAN, "/api/home/index", mac())).status).toBe(403);
      expect(s.tv.state().pending).toEqual([{ ip: LAN, model: null, mac: "Air" }]);
      s.tv.approve(LAN, true);
      expect(s.rows()).toMatchObject([{ kind: "mac", name: "Air" }]);
    }
  });

  test("Allow of a Mac prompt for an entry that is no Mac stores a TV", async () => {
    const s = server();
    await s.ask(LAN, "/api/videos");
    s.tv.approve(LAN, true);
    expect(s.rows()).toMatchObject([{ kind: "tv" }]);
  });

  test("POST /api/approvals/:ip grants only the kind it names, and the proxy passes it on", async () => {
    const s = server();
    s.db.query("INSERT INTO approved_device (ip, kind, via, approved_at) VALUES (?, 'mac', 'click', '2026-12-01T00:00:00Z')").run(TAIL_MAC);
    const viaProxy = (async (url: string, init?: RequestInit) => s.tv.fetch(new Request(url.replace("mini", "100.101.1.1"), { ...init, signal: null }), TAIL_MAC)) as unknown as typeof fetch;
    const allow = (ip: string, shown?: boolean) => answerHomeApproval(() => "http://mini:4401", ip, true, shown, viaProxy);
    await s.ask(LAN, "/api/home/index", mac());
    await allow(LAN);
    expect(s.tv.state().pending).toEqual([{ ip: LAN, model: null, mac: "Air" }]);
    await allow(LAN, true);
    expect(s.tv.state().pending).toEqual([]);
    expect(s.rows().find((r) => r.ip === LAN)).toMatchObject({ kind: "mac" });
  });

  test("a request with an Origin is not a companion", async () => {
    const s = server();
    await s.ask(LAN, "/api/videos", { ...mac(), origin: "null" });
    expect(s.tv.state().pending).toEqual([{ ip: LAN, model: null }]);
    s.tv.approve(LAN);
    await s.ask(LAN, "/api/videos", { ...mac(), origin: "null" });
    expect(s.tv.state().pending).toEqual([]);
    expect(s.rows()).toMatchObject([{ kind: "tv" }]);
  });

  test("the name is one short line without control or direction characters", () => {
    expect(cleanMacName("Air\n\u202eevil\u0007")).toBe("Air evil");
    expect(cleanMacName("x".repeat(500))).toHaveLength(40);
    expect(cleanMacName("\u200b")).toBe("Mac");
  });

  test("the companion's calls carry the name, and both prompts say Mac", async () => {
    expect(companionHeaders({ "content-type": "application/json" })).toEqual({ "content-type": "application/json", "x-tuva-mac": encodeURIComponent(computerName()) });
    const sent: unknown[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      sent.push((init?.headers as Record<string, string>)["x-tuva-mac"]);
      return Response.json({ server: "mini", pending: [{ ip: LAN, model: null, mac: "Air" }] });
    }) as unknown as typeof fetch;
    const got = await homeApprovals(() => "http://mini:4401", fetchFn);
    await answerHomeApproval(() => "http://mini:4401", LAN, true, true, fetchFn);
    expect(sent).toEqual(Array(2).fill(encodeURIComponent(computerName())));
    expect(homePromptText(got)).toBe(`Allow Mac “Air” at ${LAN} on mini?`);
  });
});
