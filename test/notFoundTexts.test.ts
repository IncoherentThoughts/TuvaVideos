// Mistyped page addresses get the app with status 404; the empty-library and unknown-Song texts (#339).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../src/server/app";
import { loadConfig } from "../src/server/config";
import { matchTvRoute } from "../src/server/tvRoutes";
import { emptyGridText, songSourceText } from "../src/web/emptyTexts";

const base = mkdtempSync(join(tmpdir(), "tuva-404-"));
let app: App;
let local: string;

beforeAll(async () => {
  const dir = join(base, "videos");
  mkdirSync(dir);
  app = await startApp(loadConfig({ TUVA_DATA_DIR: join(base, "data"), TUVA_PORT: "0", TUVA_TV_PORT: "0", TUVA_NO_OPEN: "1", TUVA_LOCAL_ROOT: dir, TUVA_TRASH: "/bin/false" }));
  local = `http://localhost:${app.server.port}`;
}, 60_000);

afterAll(async () => {
  await app?.stop();
  rmSync(base, { recursive: true, force: true });
});

const HTML = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
const get = (path: string, headers: Record<string, string> = HTML, method = "GET") => fetch(local + path, { headers, method });

describe("a mistyped page address", () => {
  test("a browser gets the app's page with status 404", async () => {
    for (const path of ["/favourites", "/play/nope", "/lyrics/not-an-id", "/songs/extra", "/apiary"]) {
      const r = await get(path);
      expect([path, r.status, r.headers.get("content-type")]).toEqual([path, 404, "text/html; charset=utf-8"]);
      expect(await r.text()).toContain('src="/app.js"');
    }
    expect((await get("/favorites")).status).toBe(200);
  });
  test("API, media, asset paths and other requests answer as before", async () => {
    const json404 = async (r: Response) => [r.status, r.headers.get("content-type")?.startsWith("application/json")];
    for (const path of ["/api", "/api/nope", "/copy/abc", "/thumbs/x", "/live/x", "/themes/nope", "/fonts/x", "/missing.js", "/favicon.ico"]) {
      expect([path, ...(await json404(await get(path)))]).toEqual([path, 404, true]);
    }
    expect(await json404(await get("/favourites", { accept: "*/*" }))).toEqual([404, true]);
    expect(await json404(await get("/favourites", HTML, "POST"))).toEqual([404, true]);
    expect((await get("/favourites", { ...HTML, host: "rebind.evil.example" })).status).toBe(403);
  });
  test("the server for TVs and other Macs does not let it through", () => {
    for (const path of ["/favourites", "/songs", "/index.html"]) expect(matchTvRoute("GET", path)).toBeNull();
  });
});

describe("texts", () => {
  test("an empty library is not blamed on filters", () => {
    expect(emptyGridText(0, 1)).toBe("No Videos were found in the folder yet.");
    expect(emptyGridText(0, 0)).toBe("No Videos yet.");
    expect(emptyGridText(3, 1)).toBe("No Videos match these filters.");
  });
  test("an unknown Song is not said to be from the archive", () => {
    expect(songSourceText(null)).toBe("");
    expect(songSourceText({ local: false, videos: [{}] })).toBe("Lyrics from the archive.");
    expect(songSourceText({ local: false, videos: [] })).toBe("No Video in your library performs this Song.");
    expect(songSourceText({ local: true, videos: [{}] })).toBe("A local Song: created in this library, not in the archive. ");
    expect(songSourceText({ local: true, videos: [] })).toBe("A local Song: created in this library, not in the archive. No Video in your library performs this Song.");
  });
});
