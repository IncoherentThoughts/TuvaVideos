// Edits made while a Video is being shared (#327; sharing-spec §6.6): the drain over a real companion and a small
// in-memory archive, with the local edits made while the insert is on its way.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../src/server/app";
import { loadConfig } from "../src/server/config";
import { listShelved, writeSessionRecord } from "../src/server/localCopy/meta";
import type { RpcClient } from "../src/shared/archive";
import { drainDeps, readShareBatch } from "../src/web/sharing";
import { drainPendingShare } from "../src/shared/share";
import { jsonInit } from "./helpers/http";
import { insertChapter, insertVideo } from "./helpers/seed";

const root = mkdtempSync(join(tmpdir(), "tuva-share-edits-"));
let app: App;
let base = "";
const realFetch = globalThis.fetch;

beforeAll(async () => {
  mkdirSync(join(root, "videos"));
  app = await startApp(loadConfig({ TUVA_DATA_DIR: join(root, "data"), TUVA_PORT: "0", TUVA_NO_OPEN: "1", TUVA_LOCAL_ROOT: join(root, "videos"), TUVA_EXTERNAL_ROOT: join(root, "ext") }));
  base = `http://localhost:${app.server.port}`;
  // the companion takes these writes from its own page only: send what a browser would
  globalThis.fetch = ((input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", base);
    return realFetch(input, { ...init, headers });
  }) as typeof fetch;
  writeSessionRecord(app.db, { userId: "11111111-1111-4111-8111-111111111111", grantLevel: "editor" });
}, 60_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await app?.stop();
  rmSync(root, { recursive: true, force: true });
});

const local = async (path: string, method: string, body?: unknown) => {
  const r = await fetch(base + path, jsonInit({ method, body: body === undefined ? undefined : JSON.stringify(body) }));
  expect(r.ok).toBe(true);
  return (await r.json()) as any;
};

/** The archive: `insert` keeps the payload's rows, the later writes change them; each answers with the whole Video. */
function archive(during: () => Promise<unknown>, fail: (op: string) => boolean = () => false) {
  const videos = new Map<string, any>();
  const chapters = new Map<string, any>();
  const writes: string[] = [];
  let tick = 0;
  const stamp = () => `2027-01-01T00:00:${String(++tick).padStart(2, "0")}.000000+00:00`;
  const chapter = (videoId: string, c: any) => ({ song_id: null, proposed_song_id: null, version_id: null, proposed_version_id: null, title_latin: null, created_at: stamp(), updated_at: stamp(), ...c, video_id: videoId });
  const bundle = (id: string) => ({ data: { tables: { videos: [videos.get(id)], video_chapters: [...chapters.values()].filter((c) => c.video_id === id) }, tombstones: [] }, error: null, status: 200 });
  const rpc = {
    async rpc(fn: string, a: any) {
      const what = `${fn} ${a.p_op}`;
      if (a.p_op === "insert") {
        const { chapters: cs = [], artists: _, ...cols } = a.p_payload;
        videos.set(a.p_target, { id: a.p_target, instagram_id: null, rutube_id: null, poster_path: null, deleted_at: null, deleted_by: null, delete_reason: null, created_at: stamp(), updated_at: stamp(), ...cols });
        for (const c of cs) chapters.set(c.id, chapter(a.p_target, c));
        await during();
        return bundle(a.p_target);
      }
      if (fail(what)) return { data: null, error: { code: "42501", message: "no" }, status: 403 };
      writes.push(what);
      if (fn === "write_videos") {
        Object.assign(videos.get(a.p_target), a.p_payload, { updated_at: stamp() });
        return bundle(a.p_target);
      }
      let videoId = a.p_target;
      if (a.p_op === "add") chapters.set(a.p_payload.id, chapter(a.p_target, a.p_payload));
      else {
        videoId = chapters.get(a.p_target).video_id;
        if (a.p_op === "delete") chapters.delete(a.p_target);
        else Object.assign(chapters.get(a.p_target), a.p_payload, { updated_at: stamp() });
      }
      videos.get(videoId).updated_at = stamp();
      return bundle(videoId);
    },
  } as unknown as RpcClient;
  return { rpc, videos, chapters, writes };
}

function queued(hash: string) {
  const id = insertVideo(app.db, { title: "Scanned", content_hash: hash, type: "song", pending_share: 1 });
  const kept = insertChapter(app.db, { video_id: id, start_s: 10, title: "Verse" });
  const gone = insertChapter(app.db, { video_id: id, start_s: 20, title: "Coda" });
  return { id, kept, gone };
}
const drain = async (rpc: RpcClient) => drainPendingShare((await readShareBatch(base))!, drainDeps(rpc, base));

describe("an edit made while a Video is being shared (#327)", () => {
  test("title, Type and Chapters changed meanwhile are written to the now Shared Video; nothing stays shelved", async () => {
    const v = queued("h-1");
    let added = "";
    const a = archive(async () => {
      await local(`/api/videos/${v.id}`, "PATCH", { title: "My new title", type: "concert" });
      await local(`/api/chapters/${v.kept}`, "PATCH", { title: "First verse" });
      await local(`/api/chapters/${v.gone}`, "DELETE");
      added = (await local(`/api/videos/${v.id}/chapters`, "POST", { startS: 30, title: "Encore" })).id;
      await local(`/api/chapters/${added}/favorite`, "POST", { favorite: true });
    });
    expect(await drain(a.rpc)).toMatchObject({ shared: 1, errors: [] });
    expect(a.videos.get(v.id)).toMatchObject({ title: "My new title", type: "concert" });
    expect([...a.chapters.values()].map((c) => c.title).sort()).toEqual(["Encore", "First verse"]);
    expect(await local(`/api/videos/${v.id}`, "GET")).toMatchObject({ title: "My new title", type: "concert", shared: true });
    const held = await local(`/api/videos/${v.id}/chapters`, "GET");
    expect(held.map((c: any) => [c.id, c.title, !!c.favoritedAt])).toEqual([[v.kept, "First verse", false], [added, "Encore", true]]);
    expect(listShelved(app.db, v.id)).toEqual([]);
  });

  test("nothing changed meanwhile: no further write", async () => {
    const v = queued("h-2");
    const a = archive(async () => {});
    expect(await drain(a.rpc)).toMatchObject({ shared: 1, errors: [] });
    expect(a.writes).toEqual([]);
    expect(listShelved(app.db, v.id)).toEqual([]);
  });

  test("a write that cannot be sent stays Shelved", async () => {
    const v = queued("h-3");
    const a = archive(() => local(`/api/videos/${v.id}`, "PATCH", { title: "Kept for later" }), (w) => w === "write_videos update");
    expect(await drain(a.rpc)).toMatchObject({ shared: 1, errors: [] });
    expect(listShelved(app.db, v.id).map((s) => s.payload)).toEqual([expect.objectContaining({ kind: "title", title: "Kept for later" })]);
  });
});
