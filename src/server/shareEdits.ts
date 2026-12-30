// Edits made while a Video is being shared (docs/sharing-spec.md §6.6; issue #327). The drain's insert is built from
// the local rows, and until its result is applied the Video is still Unshared: an edit made in between is local, and the
// Shared row that comes back would overwrite it. So `pendingShareBatch` remembers what each insert was built from, and
// `applyWrite` compares the local rows with that before it applies. What changed goes back to the browser as ordinary
// writes of the now Shared Video, and is Shelved first: the browser drops the Shelved edit once its write is in the
// archive, so one that is never sent (app closed, offline, a Local Song) stays on the shelf.
import type { ShelvedValue } from "../shared/shelvedDiff";
import type { ApplySharedResult, SharedChanges } from "../shared/sharedRows";
import type { ShareFollowUp } from "../shared/share";
import type { Db } from "./db";
import { applyShared } from "./localCopy/apply";
import { getMeta, setMeta, shelve } from "./localCopy/meta";

const sentKey = (videoId: string) => `share_sent:${videoId}`;

interface Chapter {
  id: string;
  startS: number;
  title: string;
  songId: string | null;
  versionId: string | null;
  suggested: boolean;
  favoritedAt: string | null;
}
interface LinkData {
  title: string;
  titleLatin: string | null;
  latinManual: boolean;
  type: string | null;
  typeSuggested: boolean;
  songId: string | null;
  versionId: string | null;
  songSuggested: boolean;
  artists: { id: string; suggested: boolean }[];
  chapters: Chapter[];
}

type Row = Record<string, any>;

function linkData(db: Db, videoId: string): LinkData | null {
  const v = db.query("SELECT * FROM videos WHERE id = ?").get(videoId) as Row | null;
  if (!v) return null;
  const artists = db.query("SELECT COALESCE(artist_id, proposed_artist_id) AS id, suggested FROM video_artists WHERE video_id = ? ORDER BY position, id").all(videoId) as Row[];
  const chapters = db
    .query("SELECT c.*, l.favorited_at FROM video_chapters c LEFT JOIN chapter_local l ON l.chapter_id = c.id WHERE c.video_id = ? ORDER BY c.start_s, c.id")
    .all(videoId) as Row[];
  return {
    title: v.title,
    titleLatin: v.title_latin,
    latinManual: v.title_latin_source === "manual",
    type: v.type,
    typeSuggested: !!v.type_suggested,
    songId: v.song_id ?? v.proposed_song_id,
    versionId: v.version_id ?? v.proposed_version_id,
    songSuggested: !!v.song_suggested,
    artists: artists.map((a) => ({ id: a.id, suggested: !!a.suggested })),
    chapters: chapters.map((c) => ({
      id: c.id, startS: c.start_s, title: c.title ?? "", songId: c.song_id ?? c.proposed_song_id, versionId: c.version_id ?? c.proposed_version_id,
      suggested: !!c.suggested, favoritedAt: c.favorited_at ?? null,
    })),
  };
}

/** Remembers what a queued Video's insert is being built from (`pendingShareBatch`). */
export function rememberSent(db: Db, videoId: string) {
  setMeta(db, sentKey(videoId), JSON.stringify(linkData(db, videoId)));
}

/** A `local_*` id the insert named is a Proposed (or deduped) row in what came back: the same place, the other id. */
function sharedIds(sent: LinkData, videoId: string, batch: SharedChanges): Map<string, string> {
  const map = new Map<string, string>();
  const pair = (from: string | null | undefined, to: unknown) => {
    if (from && typeof to === "string") map.set(from, to);
  };
  const v = batch.tables?.videos?.find((x) => x.id === videoId);
  pair(sent.songId, v?.song_id ?? v?.proposed_song_id);
  pair(sent.versionId, v?.version_id ?? v?.proposed_version_id);
  const artists = (batch.tables?.video_artists ?? []).filter((a) => a.video_id === videoId).sort((a, b) => a.position - b.position);
  sent.artists.forEach((a, i) => pair(a.id, artists[i]?.artist_id ?? artists[i]?.proposed_artist_id));
  for (const c of sent.chapters) {
    const there = batch.tables?.video_chapters?.find((x) => x.id === c.id);
    pair(c.songId, there?.song_id ?? there?.proposed_song_id);
    pair(c.versionId, there?.version_id ?? there?.proposed_version_id);
  }
  return map;
}

type Change = { op: ShareFollowUp["op"]; keep: ShelvedValue | null };

/**
 * What a person changed since the insert was built. A matcher's value stays Suggested, so only values without the flag
 * count (an edit or a confirmation clears it). `id` turns `local_*` ids into the ones the archive has now.
 */
export function editsSince(sent: LinkData, now: LinkData, id: (x: string) => string = (x) => x): Change[] {
  const out: Change[] = [];
  const idOrNull = (x: string | null) => (x == null ? null : id(x));
  const latin = now.latinManual && now.titleLatin !== sent.titleLatin;
  if (now.title !== sent.title || latin) {
    out.push({
      op: { kind: "video.update", patch: { title: now.title, ...(latin ? { titleLatin: now.titleLatin } : {}) } },
      keep: { kind: "title", title: now.title, titleLatin: now.titleLatin },
    });
  }
  if (now.type && !now.typeSuggested && (now.type !== sent.type || sent.typeSuggested)) {
    out.push({ op: { kind: "video.update", patch: { type: now.type as never } }, keep: { kind: "type", type: now.type } });
  }
  if (!now.songSuggested && (now.songId !== sent.songId || now.versionId !== sent.versionId || sent.songSuggested)) {
    const song = { songId: idOrNull(now.songId), versionId: idOrNull(now.versionId) };
    out.push({ op: { kind: "video.update", patch: song }, keep: { kind: "song", ...song } });
  }
  const before = new Map(sent.artists.map((a) => [a.id, a.suggested]));
  const removed = sent.artists.some((a) => !now.artists.some((b) => b.id === a.id));
  const changed = now.artists.some((a) => !a.suggested && before.get(a.id) !== false);
  const moved = now.artists.length === sent.artists.length && now.artists.some((a, i) => !a.suggested && a.id !== sent.artists[i]!.id);
  if (removed || changed || moved) {
    const artistIds = now.artists.map((a) => id(a.id));
    out.push({ op: { kind: "artists.set", artistIds, suggested: now.artists.filter((a) => a.suggested).map((a) => id(a.id)) }, keep: { kind: "artists", artistIds } });
  }
  // Chapters keep their ids through the insert.
  const held = new Map(now.chapters.map((c) => [c.id, c]));
  for (const c of sent.chapters) if (!held.has(c.id)) out.push({ op: { kind: c.suggested ? "chapter.reject" : "chapter.delete", chapterId: c.id }, keep: null });
  const had = new Map(sent.chapters.map((c) => [c.id, c]));
  for (const c of now.chapters) {
    if (c.suggested) continue;
    const s = had.get(c.id);
    const edited = !s || c.startS !== s.startS || c.title !== s.title || c.songId !== s.songId || c.versionId !== s.versionId;
    if (!edited) {
      if (s.suggested) out.push({ op: { kind: "chapter.confirm", chapterId: c.id }, keep: null });
      continue;
    }
    const value = { startS: c.startS, title: c.title, songId: idOrNull(c.songId), versionId: idOrNull(c.versionId) };
    out.push({
      op: s ? { kind: "chapter.update", chapterId: c.id, patch: value } : { kind: "chapter.add", chapterId: c.id, chapter: value, favoritedAt: c.favoritedAt },
      keep: { kind: "chapter", ...value, favoritedAt: c.favoritedAt },
    });
  }
  return out;
}

/** `POST /api/cache/apply`: `applyShared`, plus the edits the applied Videos would otherwise lose (`unsent`). */
export function applyWrite(db: Db, batch: SharedChanges): ApplySharedResult & { unsent: ShareFollowUp[] } {
  return db.transaction(() => {
    const unsent: { videoId: string; changes: Change[] }[] = [];
    for (const v of batch.tables?.videos ?? []) {
      const raw = getMeta(db, sentKey(v.id));
      if (raw == null) continue;
      setMeta(db, sentKey(v.id), null);
      // Already Shared: a Sync reconciled it first, and shelved what differed (§2.3).
      if (db.query("SELECT 1 FROM video_local WHERE video_id = ? AND shared = 1").get(v.id)) continue;
      const sent = JSON.parse(raw) as LinkData | null;
      const now = linkData(db, v.id);
      if (!sent || !now) continue;
      const map = sharedIds(sent, v.id, batch);
      unsent.push({ videoId: v.id, changes: editsSince(sent, now, (x) => map.get(x) ?? x) });
    }
    const result = applyShared(db, batch);
    return {
      ...result,
      unsent: unsent.flatMap(({ videoId, changes }) => changes.map((c) => ({ videoId, op: c.op, shelvedId: c.keep ? shelve(db, videoId, c.keep) : null }))),
    };
  })();
}
