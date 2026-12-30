// The Edits view (`/edits`, sharing-spec §4.8; #337): paging with "Older edits", re-reading the list while older
// pages are shown, and the filters in the address.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { editsQuery, parseEditsSearch, type EditsPage } from "../src/shared/editHistory";
import { openDb } from "../src/server/db";
import { listEdits } from "../src/server/editHistory";
import { editsPager } from "../src/web/editsPager";
import { insertVideo, U } from "./helpers/seed";

const MIGRATIONS = join(import.meta.dir, "..", "migrations");
const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();

/** A library with `n` Edits, one per minute, and a pager over `GET /api/edits` (pages of `limit`). */
function setup(n: number, limit = 10) {
  const db = openDb(":memory:", MIGRATIONS);
  insertVideo(db, { id: U(1), title: "V", content_hash: "h" });
  let serial = 0;
  const add = (stamp: string, count = 1) => {
    for (let k = 0; k < count; k++)
      db.query("INSERT INTO video_edit_history (id, video_id, target_type, target_id, editor_id, event_type, description, created_at) VALUES (?,?,'video',?,?,'video.title_changed','x',?)")
        .run(U(1000 + ++serial), U(1), U(1), U(900), stamp);
  };
  for (let i = 1; i <= n; i++) add(at(i));
  let shown: EditsPage | null = null;
  const errors: string[] = [];
  const pager = editsPager(async (before) => listEdits(db, { before, limit }), (l) => (shown = l), (e) => errors.push(e.message));
  const stored = () => (db.query("SELECT id FROM video_edit_history ORDER BY created_at DESC, id").all() as { id: string }[]).map((r) => r.id);
  return { db, add, pager, stored, errors, shown: () => shown!, ids: () => shown!.entries.map((e) => e.id) };
}

describe("Older edits", () => {
  test("every press adds one page until the whole history is listed", async () => {
    const s = setup(35);
    await s.pager.refresh();
    let presses = 0;
    while (s.shown().next) await s.pager.older(), presses++;
    expect(presses).toBe(3);
    expect(s.ids()).toEqual(s.stored());
  });

  test("Edits sharing one timestamp at a page boundary are neither skipped nor repeated", async () => {
    const s = setup(8);
    s.add("2025-12-01T00:00:00.000Z", 25); // one write larger than a page
    s.add(at(0), 5); // and one that straddles the first page's end
    await s.pager.refresh();
    while (s.shown().next) await s.pager.older();
    expect(s.ids()).toEqual(s.stored());
  });

  test("pressing twice before the first page arrives adds two pages, not one twice", async () => {
    const s = setup(35);
    await s.pager.refresh();
    await Promise.all([s.pager.older(), s.pager.older()]);
    expect(s.ids().length).toBeGreaterThan(20); // three pages (a page holds a little under its limit)
    expect(s.ids()).toEqual(s.stored().slice(0, s.ids().length));
  });

  test("a re-read with older pages shown keeps them and lists the new Edits", async () => {
    const s = setup(45);
    await s.pager.refresh();
    await s.pager.older();
    await s.pager.older();
    const oldest = s.ids().at(-1)!;
    s.add(at(100), 12);
    await s.pager.refresh();
    expect(s.ids()).toContain(oldest);
    expect(s.ids()).toEqual(s.stored().slice(0, s.ids().length));
    while (s.shown().next) await s.pager.older();
    expect(s.ids()).toEqual(s.stored());
  });

  test("a re-read while a page is loading loses neither", async () => {
    const s = setup(35);
    await s.pager.refresh();
    const older = s.pager.older();
    s.add(at(100));
    await Promise.all([older, s.pager.refresh()]);
    expect(s.ids()).toEqual(s.stored().slice(0, s.ids().length));
    expect(s.ids().length).toBeGreaterThanOrEqual(20);
  });

  test("a closed pager (the filter changed) shows nothing from a page still loading", async () => {
    const page: EditsPage = { entries: [], editors: [], next: null };
    let release!: () => void;
    let shows = 0;
    const pager = editsPager(() => new Promise<EditsPage>((r) => (release = () => r(page))), () => shows++, () => shows++);
    const p = pager.refresh();
    await Promise.resolve();
    pager.close();
    release();
    await p;
    expect(shows).toBe(0);
  });

  test("a failed page is reported and the next press still works", async () => {
    let fail = false;
    const errors: string[] = [];
    let shown: EditsPage | null = null;
    const pager = editsPager(async () => {
      if (fail) throw new Error("edits: 500");
      return { entries: [], editors: [], next: "2026-01-01T00:00:00.000Z" };
    }, (l) => (shown = l), (e) => errors.push(e.message));
    await pager.refresh();
    fail = true;
    await pager.older();
    expect(errors).toEqual(["edits: 500"]);
    fail = false;
    shown = null;
    await pager.older();
    expect(shown).not.toBeNull();
  });
});

describe("Edits filters in the address", () => {
  test("round trip, with only the set filters written", () => {
    expect(editsQuery({ editor: "", type: "" })).toBe("");
    const f = { editor: U(900), type: "artists.|artist_link." };
    expect(parseEditsSearch(editsQuery(f))).toEqual(f);
    expect(editsQuery({ editor: "", type: "chapter." })).toBe("?type=chapter.");
  });

  test("unknown values are ignored", () => {
    expect(parseEditsSearch("?type=nope.&editor=everyone")).toEqual({ editor: "", type: "" });
  });
});
