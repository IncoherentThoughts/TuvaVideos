// Elevation as this machine's Unshared Videos see it (sharing-spec §4.4, §6.3): a tombstone with `replaced_by` moves
// their pointers from the Proposed row to the row it became.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openDb } from "../src/server/db";
import { wipeShared } from "../src/server/sync";
import { repointElevated } from "../src/server/localCopy/elevated";
import type { SharedTombstoneRow } from "../src/shared/sharedRows";
import { applyFlat } from "./helpers/archive";
import { insertChapter, insertVideo, U } from "./helpers/seed";

const open = () => openDb(":memory:", join(import.meta.dir, "..", "migrations"));
const AT = "2026-10-06T00:00:00.000000+00:00";
const [PS, PV, PA, PA2, SONG, VER, ART, ART2] = [U(901), U(902), U(903), U(904), U(1), U(2), U(3), U(4)];

const tomb = (n: number, table: "songs" | "versions" | "artists", row: string, by: string | null): SharedTombstoneRow =>
  ({ id: U(950 + n), table_name: `video_proposed_${table}`, row_id: row, kind: by ? "elevated" : "deleted", replaced_by: by, at: AT });
const TOMBSTONES = [tomb(1, "songs", PS, SONG), tomb(2, "versions", PV, VER), tomb(3, "artists", PA, ART)];
const ARCHIVE = {
  songs: [{ id: SONG, name: "Elevated Song", slug: "e", is_hidden: false, updated_at: AT }],
  artists: [{ id: ART, name: "Elevated Artist", slug: "a", updated_at: AT }],
};

const link = (db: ReturnType<typeof open>, n: number, video: string, pos: number, artist: string | null, proposed: string | null, suggested = 0) =>
  db.query("INSERT INTO video_artists (id, video_id, artist_id, proposed_artist_id, position, suggested, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(U(800 + n), video, artist, proposed, pos, suggested, AT);
const links = (db: ReturnType<typeof open>, video: string) =>
  db.query("SELECT artist_id, proposed_artist_id, position, suggested FROM video_artists WHERE video_id = ? ORDER BY position").all(video);
const pointers = (db: ReturnType<typeof open>, table: string, id: string) =>
  db.query(`SELECT song_id, proposed_song_id, version_id, proposed_version_id FROM ${table} WHERE id = ?`).get(id);
const MOVED = { song_id: SONG, proposed_song_id: null, version_id: VER, proposed_version_id: null };
const hits = (db: ReturnType<typeof open>, id: string) => (db.query("SELECT text FROM search WHERE ref_id = ?").get(id) as { text: string } | null)?.text ?? "";

/** An Unshared Video and Chapter tagged with the Proposed rows. */
function tagged(db: ReturnType<typeof open>) {
  applyFlat(db, {
    video_proposed_songs: [{ id: PS, name: "Proposed Song", updated_at: AT } as any],
    video_proposed_artists: [{ id: PA, name: "Proposed Artist", updated_at: AT } as any],
  });
  const video = insertVideo(db, { youtube_id: "mine0000000", title: "Mine", proposed_song_id: PS, proposed_version_id: PV });
  const chapter = insertChapter(db, { video_id: video, start_s: 0, title: "One", source: "manual", proposed_song_id: PS, proposed_version_id: PV });
  return { video, chapter };
}

describe("elevated Proposed rows", () => {
  test("an Unshared Video, its Chapter and its Artist links follow, and are reindexed; twice is the same", () => {
    const db = open();
    const { video, chapter } = tagged(db);
    link(db, 1, video, 0, ART2, null);
    link(db, 2, video, 1, null, PA);
    for (let i = 0; i < 2; i++) {
      applyFlat(db, { ...ARCHIVE, tombstones: TOMBSTONES });
      expect(pointers(db, "videos", video)).toEqual(MOVED);
      expect(pointers(db, "video_chapters", chapter)).toEqual(MOVED);
      expect(links(db, video)).toEqual([
        { artist_id: ART2, proposed_artist_id: null, position: 0, suggested: 0 },
        { artist_id: ART, proposed_artist_id: null, position: 1, suggested: 0 },
      ]);
      expect(hits(db, video)).toContain("Elevated Song");
      expect(hits(db, ART)).toContain("Elevated Artist");
    }
  });

  test("a Video already linking the target keeps one link, in the earlier place, confirmed if either was", () => {
    const db = open();
    const { video } = tagged(db);
    link(db, 1, video, 0, null, PA);
    link(db, 2, video, 1, ART2, null);
    link(db, 3, video, 2, ART, null, 1);
    db.query("INSERT INTO video_artist_rejections (id, video_id, proposed_artist_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(U(810), video, PA2, AT, AT);
    applyFlat(db, { ...ARCHIVE, tombstones: [...TOMBSTONES, tomb(4, "artists", PA2, ART2)] });
    expect(links(db, video)).toEqual([
      { artist_id: ART, proposed_artist_id: null, position: 0, suggested: 0 },
      { artist_id: ART2, proposed_artist_id: null, position: 1, suggested: 0 },
    ]);
    expect(db.query("SELECT artist_id, proposed_artist_id FROM video_artist_rejections").get()).toEqual({ artist_id: ART2, proposed_artist_id: null });
  });

  test("pointers an earlier Sync left dangling are repaired from the stored tombstones; a chain is followed", () => {
    const db = open();
    const { video, chapter } = tagged(db);
    link(db, 1, video, 0, null, PA);
    // As the earlier Sync left it: tombstones stored, Proposed rows gone, pointers untouched.
    for (const t of [...TOMBSTONES.slice(0, 2), tomb(3, "artists", PA, PA2), tomb(4, "artists", PA2, ART)])
      db.query("INSERT INTO shared_tombstone (id, table_name, row_id, kind, replaced_by, at) VALUES (?, ?, ?, ?, ?, ?)").run(t.id, t.table_name, t.row_id, t.kind, t.replaced_by, t.at);
    applyFlat(db, ARCHIVE);
    expect(pointers(db, "videos", video)).toEqual(MOVED);
    expect(pointers(db, "video_chapters", chapter)).toEqual(MOVED);
    expect(links(db, video)).toEqual([{ artist_id: ART, proposed_artist_id: null, position: 0, suggested: 0 }]);
  });

  test("a full refetch keeps what the stored tombstones say before it wipes them", () => {
    const db = open();
    const { video } = tagged(db);
    const t = TOMBSTONES[0]!;
    db.query("INSERT INTO shared_tombstone (id, table_name, row_id, kind, replaced_by, at) VALUES (?, ?, ?, ?, ?, ?)").run(t.id, t.table_name, t.row_id, t.kind, t.replaced_by, t.at);
    wipeShared(db);
    expect(pointers(db, "videos", video)).toMatchObject({ song_id: SONG, proposed_song_id: null });
  });

  test("a Local Version under a Proposed Song moves with it, renamed if the target has its label", () => {
    const db = open();
    const ins = db.prepare("INSERT INTO local_version (id, song_id, label, display_order, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)");
    ins.run(U(820), PS, "Mine", AT, AT);
    ins.run(U(821), PS, "Live", AT, AT);
    ins.run(U(822), SONG, "Live", AT, AT);
    applyFlat(db, { ...ARCHIVE, tombstones: TOMBSTONES });
    expect(db.query("SELECT song_id, label FROM local_version ORDER BY id").all()).toEqual([
      { song_id: SONG, label: "Mine" }, { song_id: SONG, label: "Live (2)" }, { song_id: SONG, label: "Live" },
    ]);
  });

  test("a tombstone without replaced_by, and a Shared Video's pointer, are left alone", () => {
    const db = open();
    const { video } = tagged(db);
    const shared = insertVideo(db, { youtube_id: "shared00000", title: "Shared", proposed_song_id: PS, shared: 1 });
    link(db, 1, video, 0, null, PA);
    applyFlat(db, { tombstones: [tomb(1, "songs", PS, null), tomb(3, "artists", PA, null)] });
    expect(pointers(db, "videos", video)).toMatchObject({ proposed_song_id: PS, song_id: null });
    expect(links(db, video)).toMatchObject([{ proposed_artist_id: PA }]);
    applyFlat(db, { tombstones: [tomb(5, "songs", PS, SONG)] });
    expect(pointers(db, "videos", shared)).toMatchObject({ proposed_song_id: PS, song_id: null });
    expect(repointElevated(db).videos.size).toBe(0);
  });
});
