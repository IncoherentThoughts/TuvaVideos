// Elevation as this machine's own rows see it (docs/sharing-spec.md §4.4, §6.3). The archive repoints the Shared rows
// before it deletes a Proposed one; nothing repoints what only this machine holds. The stored tombstones say where each
// pointer goes (`replaced_by`), so this moves whatever still names a replaced row: the row a batch just took away, and
// one an earlier Sync left dangling. Running it again finds nothing.
//
// SQL only; runs inside the caller's transaction. The caller reindexes what is returned.
import type { Db } from "../db";

export interface Repointed {
  videos: Set<string>;
  chapters: Set<string>;
  artists: Set<string>;
  songs: Set<string>;
  versions: Set<string>;
}

type Kind = "songs" | "versions" | "artists";

interface Dangling {
  id: string;
  owner: string;
  old: string;
}

/** `replaced_by`, following rows that were themselves replaced (never round a cycle). */
function targetOf(db: Db, kind: Kind, rowId: string): string {
  const next = db.prepare("SELECT replaced_by AS r FROM shared_tombstone WHERE table_name = ? AND row_id = ? AND replaced_by IS NOT NULL");
  const seen = new Set<string>();
  let at = rowId;
  while (!seen.has(at)) {
    seen.add(at);
    const to = (next.get(`video_proposed_${kind}`, at) as { r: string } | null)?.r;
    if (!to) break;
    // Elevation keeps the Proposed id (§4.4): the row is now the archive row of the same id.
    if (to === at) return at;
    at = to;
  }
  return at;
}

/** Rows of `table` whose `column` names a replaced Proposed row, on a Video that is not Shared. */
function dangling(db: Db, kind: Kind, table: string, column: string, videoColumn: string): Dangling[] {
  return db.query(
    `SELECT x.id, x.${videoColumn} AS owner, x.${column} AS old FROM ${table} x
       JOIN shared_tombstone t ON t.table_name = 'video_proposed_${kind}' AND t.row_id = x.${column} AND t.replaced_by IS NOT NULL
      WHERE NOT EXISTS (SELECT 1 FROM video_local l WHERE l.video_id = x.${videoColumn} AND l.shared = 1)`,
  ).all() as Dangling[];
}

export function repointElevated(db: Db): Repointed {
  const out: Repointed = { videos: new Set(), chapters: new Set(), artists: new Set(), songs: new Set(), versions: new Set() };

  for (const kind of ["songs", "versions"] as const) {
    const one = kind === "songs" ? "song" : "version";
    for (const [table, videoColumn, changed] of [["videos", "id", out.videos], ["video_chapters", "video_id", out.chapters]] as const) {
      for (const r of dangling(db, kind, table, `proposed_${one}_id`, videoColumn)) {
        const to = targetOf(db, kind, r.old);
        db.query(`UPDATE ${table} SET ${one}_id = ?, proposed_${one}_id = NULL WHERE id = ?`).run(to, r.id);
        changed.add(r.id);
        out[kind].add(r.old).add(to);
      }
    }
  }

  for (const r of dangling(db, "artists", "video_artists", "proposed_artist_id", "video_id")) {
    const to = targetOf(db, "artists", r.old);
    const held = db.query("SELECT id FROM video_artists WHERE video_id = ? AND artist_id = ?").get(r.owner, to) as { id: string } | null;
    if (held) {
      // One link per Artist: it takes the earlier of the two places, and is confirmed if either was.
      const gone = db.query("DELETE FROM video_artists WHERE id = ? RETURNING position, suggested").get(r.id) as { position: number; suggested: number };
      db.query("UPDATE video_artists SET position = MIN(position, ?), suggested = MIN(suggested, ?) WHERE id = ?").run(gone.position, gone.suggested, held.id);
    } else {
      db.query("UPDATE video_artists SET artist_id = ?, proposed_artist_id = NULL WHERE id = ?").run(to, r.id);
    }
    out.videos.add(r.owner);
    out.artists.add(r.old).add(to);
  }
  for (const r of dangling(db, "artists", "video_artist_rejections", "proposed_artist_id", "video_id")) {
    db.query("UPDATE OR IGNORE video_artist_rejections SET artist_id = ?, proposed_artist_id = NULL WHERE id = ?").run(targetOf(db, "artists", r.old), r.id);
    // Ignored above: the target is already rejected for this Video.
    db.query("DELETE FROM video_artist_rejections WHERE id = ? AND proposed_artist_id IS NOT NULL").run(r.id);
  }

  // Local Versions written under a Proposed Song. A label is unique per Song, so a clash is numbered, not dropped.
  const locals = db.query(
    `SELECT v.id, v.song_id AS old, v.label FROM local_version v
       JOIN shared_tombstone t ON t.table_name = 'video_proposed_songs' AND t.row_id = v.song_id AND t.replaced_by IS NOT NULL`,
  ).all() as { id: string; old: string; label: string }[];
  for (const v of locals) {
    const to = targetOf(db, "songs", v.old);
    if (to === v.old) continue;
    const taken = db.prepare("SELECT 1 FROM version_all WHERE song_id = ? AND lower(label) = lower(?)");
    let label = v.label;
    for (let n = 2; taken.get(to, label); n++) label = `${v.label} (${n})`;
    db.query("UPDATE local_version SET song_id = ?, label = ? WHERE id = ?").run(to, label, v.id);
    out.versions.add(v.id);
    out.songs.add(v.old).add(to);
  }
  return out;
}
