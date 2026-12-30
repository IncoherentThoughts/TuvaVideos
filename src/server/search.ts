import type { Db } from "./db";
import { log } from "./log";
import { videosPerforming } from "./songs";
import { splitAlternates } from "../shared/songNames";
import { foldQuery, foldSegments, foldText, words } from "../shared/fold";
import {
  effectiveGroups, hasVideoFilters, parseQuery, rowCap, type Group, type ParsedQuery,
} from "../shared/filters";
import { LYRICS_ONLY_SCORE, lyricsSearchable, scoreFolded, scoreSegments, songPenalty, tierOf, videoPenalty } from "../shared/score";
import { artistKeyMatches } from "../shared/libraryView";
import type { SearchGroup, SearchResponse, SearchRow } from "../shared/types";

export { foldText };

// ---------------------------------------------------------------------------------------------------------------
// Index (spec 6.1, data-model.md Search). One FTS5 table, rebuilt after every scan, import or Latin-title run.
// `text` holds the original and the Latin title (or a Song's alternates) joined with " | "; `text_folded` holds
// the folded form of each, same order, same separator. `kind` is one of video | chapter | artist | song | lyric,
// plus track | album (added by #23 so the Tracks and Albums groups have rows once the Mirror exists).
// ---------------------------------------------------------------------------------------------------------------

export const SEP = " | ";

export function hasTable(db: Db, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Lyric HTML to plain lines: one `<p>` (or `<br>`) is one line, blank paragraphs are dropped, tags and markers stripped. */
export function htmlToLines(html: string | null | undefined): string[] {
  if (!html) return [];
  return html
    .replace(/<\/p\s*>|<br\s*\/?>/gi, "\n")
    .replace(/<sup\b[^>]*>.*?<\/sup>/gis, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e] ?? (/^#\d+$/.test(e) ? String.fromCodePoint(Number(e.slice(1))) : m))
    .replace(/[\u200b\u2028\u2029]/g, " ")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

export { splitAlternates };

export interface IndexStats {
  video: number; chapter: number; artist: number; song: number; lyric: number; track: number; album: number;
  total: number; ms: number;
}

/** Rebuilds the whole `search` table in one transaction. Mirror sections are skipped when their tables are absent. */
export function rebuildSearchIndex(db: Db): IndexStats {
  const t0 = performance.now();
  const stats: IndexStats = { video: 0, chapter: 0, artist: 0, song: 0, lyric: 0, track: 0, album: 0, total: 0, ms: 0 };
  const ins = db.prepare("INSERT INTO search (kind, ref_id, text, text_folded) VALUES (?, ?, ?, ?)");
  const add = (kind: keyof Omit<IndexStats, "total" | "ms">, ref: string | number, parts: (string | null | undefined)[]) => {
    const p = parts.filter((x): x is string => !!x && x.trim() !== "");
    if (!p.length) return;
    ins.run(kind, String(ref), p.join(SEP), foldSegments(p));
    stats[kind]++;
  };
  db.transaction(() => {
    db.exec("DELETE FROM search");
    // A Video's row carries its linked Song's names (confirmed or Suggested) after the titles, so a Song search finds its Videos.
    for (const r of db.query(VIDEO_INDEX_SQL).all() as VideoIndexRow[]) add("video", r.id, videoSegments(r));
    for (const r of db.query("SELECT id, title, title_latin FROM chapter_full").all() as { id: string; title: string; title_latin: string | null }[])
      add("chapter", r.id, [r.title, r.title_latin]);
    for (const r of db.query("SELECT id, name, name_latin FROM artist_all").all() as { id: string; name: string; name_latin: string | null }[])
      add("artist", r.id, [r.name, r.name_latin]);

    // Archive sections (the Local copy, filled by Sync). A schema mismatch skips the section, never the scan.
    const section = (table: string, fn: () => void) => {
      if (!hasTable(db, table)) return;
      try {
        fn();
      } catch (e) {
        log(`search index: skipping ${table}: ${e}`);
      }
    };
    // Songs and Versions come through the song_all / version_all views: archive, Proposed and local rows together.
    section("archive_song", () => {
      for (const s of db.query("SELECT id, name, english_name, alternate_titles, alternate_spellings FROM song_all").all() as any[]) add("song", s.id, songSegments(s));
    });
    section("archive_version", () => {
      for (const v of db.query("SELECT id, cyrillic, transliteration, translation FROM version_all").all() as any[]) {
        for (const [ref, line] of lyricSegments(v)) add("lyric", ref, [line]);
      }
    });
    section("archive_track", () => {
      for (const t of db.query("SELECT id, name FROM archive_track").all() as any[]) add("track", t.id, [t.name]);
    });
    section("archive_album", () => {
      for (const a of db.query("SELECT id, name FROM archive_album").all() as any[]) add("album", a.id, [a.name]);
    });
  })();
  stats.total = stats.video + stats.chapter + stats.artist + stats.song + stats.lyric + stats.track + stats.album;
  stats.ms = Math.round(performance.now() - t0);
  return stats;
}

// Positional segments for songPenalty: 0 name, 1 English (the name again when absent, so alternates stay at 2+), then
// one folded segment per alternate title and per alternate spelling.
const songSegments = (s: { name: string; english_name: string | null; alternate_titles: string | null; alternate_spellings: string | null }) =>
  [s.name, s.english_name ?? s.name, ...splitAlternates(s.alternate_titles), ...splitAlternates(s.alternate_spellings)];
/** One index row per line per Script of a Version: ref `versionId:script:lineNo`. */
function lyricSegments(v: { id: string; cyrillic: string | null; transliteration: string | null; translation: string | null }): [string, string][] {
  const out: [string, string][] = [];
  for (const script of ["cyrillic", "transliteration", "translation"] as const) htmlToLines(v[script]).forEach((line, i) => out.push([`${v.id}:${script}:${i + 1}`, line]));
  return out;
}

/** One Song's index row (a Local Song created, renamed or deleted), replaced in place. */
export function indexSong(db: Db, id: string) {
  db.query("DELETE FROM search WHERE kind = 'song' AND ref_id = ?").run(id);
  const s = db.query("SELECT id, name, english_name, alternate_titles, alternate_spellings FROM song_all WHERE id = ?").get(id) as any;
  if (!s) return;
  const p = songSegments(s).filter((x): x is string => !!x && x.trim() !== "");
  if (p.length) db.query("INSERT INTO search (kind, ref_id, text, text_folded) VALUES ('song', ?, ?, ?)").run(id, p.join(SEP), foldSegments(p));
}

/** One Version's lyric rows (a Local Version written, edited or deleted), replaced in place. */
export function indexVersion(db: Db, id: string) {
  db.query("DELETE FROM search WHERE kind = 'lyric' AND ref_id LIKE ?").run(`${id}:%`);
  const v = db.query("SELECT id, cyrillic, transliteration, translation FROM version_all WHERE id = ?").get(id) as any;
  if (!v) return;
  const ins = db.prepare("INSERT INTO search (kind, ref_id, text, text_folded) VALUES ('lyric', ?, ?, ?)");
  for (const [ref, line] of lyricSegments(v)) if (line.trim()) ins.run(ref, line, foldSegments([line]));
}

/** One Video's index row, replaced in place (a title edit does not need a rebuild of the lyrics). */
interface VideoIndexRow { id: string; title: string; title_latin: string | null; song_name: string | null; song_en: string | null }
const VIDEO_INDEX_SQL = `SELECT v.id, v.title, v.title_latin, s.name AS song_name, s.english_name AS song_en
  FROM video_full v LEFT JOIN song_all s ON s.id = v.song_id`;
const videoSegments = (r: VideoIndexRow) => [r.title, r.title_latin ?? "", r.song_name, r.song_en];

export function reindexVideo(db: Db, id: string) {
  db.query("DELETE FROM search WHERE kind = 'video' AND ref_id = ?").run(id);
  const r = db.query(`${VIDEO_INDEX_SQL} WHERE v.id = ?`).get(id) as VideoIndexRow | null;
  if (!r) return;
  const p = videoSegments(r).filter((x): x is string => !!x && x.trim() !== "");
  db.query("INSERT INTO search (kind, ref_id, text, text_folded) VALUES ('video', ?, ?, ?)").run(String(r.id), p.join(SEP), foldSegments(p));
}

/** One Chapter's index row, replaced in place (or removed when the Chapter is gone). */
export function reindexChapter(db: Db, id: string) {
  db.query("DELETE FROM search WHERE kind = 'chapter' AND ref_id = ?").run(id);
  const r = db.query("SELECT id, title, title_latin FROM chapter_full WHERE id = ?").get(id) as { id: string; title: string; title_latin: string | null } | null;
  if (!r) return;
  const p = [r.title, r.title_latin].filter((x): x is string => !!x && x.trim() !== "");
  if (!p.length) return;
  db.query("INSERT INTO search (kind, ref_id, text, text_folded) VALUES ('chapter', ?, ?, ?)").run(String(r.id), p.join(SEP), foldSegments(p));
}

/** One Artist's index row (an Artist applied, a Local Artist created from the chip editor), replaced in place. */
export function indexArtist(db: Db, id: string) {
  db.query("DELETE FROM search WHERE kind = 'artist' AND ref_id = ?").run(id);
  const r = db.query("SELECT id, name, name_latin FROM artist_all WHERE id = ?").get(id) as { id: string; name: string; name_latin: string | null } | null;
  if (!r) return;
  const p = [r.name, r.name_latin].filter((x): x is string => !!x && x.trim() !== "");
  db.query("INSERT INTO search (kind, ref_id, text, text_folded) VALUES ('artist', ?, ?, ?)").run(String(r.id), p.join(SEP), foldSegments(p));
}

/** Kept for ticket #22's callers. */
export const rebuildVideoSearch = rebuildSearchIndex;

// ---------------------------------------------------------------------------------------------------------------
// Query (spec 6.2). FTS5 supplies lyric candidates and prefix candidates; an instr() scan over the short rows adds
// "contains" candidates (an FTS token can only match from its start); the #12 scorer orders them per group.
// ---------------------------------------------------------------------------------------------------------------

export interface SearchEnv {
  /** True when the Root is mounted and answering. */
  isRootAvailable(rootId: number): boolean;
}

interface Cand {
  kind: string;
  ref: string;
  text: string;
  folded: string;
}

interface VideoFacts {
  id: string;
  title: string;
  type: string;
  fav: boolean;
  shared: boolean;
  songId: string | null;
  songSuggested: boolean;
  durationS: number | null;
  available: boolean;
  artistKeys: string[];
}

function loadVideoFacts(db: Db, env: SearchEnv, needArtists: boolean): Map<string, VideoFacts> {
  const out = new Map<string, VideoFacts>();
  for (const v of db.query("SELECT id, title, type, favorited_at, song_id, song_suggested, shared FROM video_full").all() as any[])
    out.set(v.id, { id: v.id, title: v.title, type: v.type, fav: !!v.favorited_at, shared: !!v.shared, songId: v.song_id, songSuggested: !!v.song_suggested, durationS: null, available: false, artistKeys: [] });
  for (const c of db.query("SELECT video_id, root_id, missing_since, duration_s FROM copy").all() as any[]) {
    const f = out.get(c.video_id);
    if (!f) continue;
    const ok = !c.missing_since && env.isRootAvailable(c.root_id);
    if (ok) f.available = true;
    if (c.duration_s != null && (f.durationS == null || ok)) f.durationS = c.duration_s;
  }
  if (needArtists) {
    for (const r of db.query("SELECT va.video_id, a.name, a.name_latin FROM video_artist_full va JOIN artist_all a ON a.id = va.artist_id").all() as any[]) {
      const f = out.get(r.video_id);
      if (!f) continue;
      f.artistKeys.push(foldQuery(r.name));
      if (r.name_latin) f.artistKeys.push(foldQuery(r.name_latin));
    }
  }
  return out;
}

const nameOf = (text: string) => text.split(SEP)[0] ?? text;

export type SearchResult = SearchResponse & { parsed: ParsedQuery };

export function runSearch(db: Db, env: SearchEnv, q: string, opts: { cap?: number } = {}): SearchResult {
  const t0 = performance.now();
  const parsed = parseQuery(q);
  const needle = foldQuery(parsed.text);
  const groups = effectiveGroups(parsed);
  // `opts.cap` lets the results page (/search) ask for more rows than the dropdown shows.
  const cap = opts.cap && opts.cap > 0 ? opts.cap : rowCap(parsed);
  const bare = needle === "";
  if (bare && !(parsed.groups.length || hasVideoFilters(parsed) || parsed.lyricsOnly)) return { needle, groups: [], ms: 0, parsed };

  const wantVideos = groups.includes("videos");
  const videoFilters = hasVideoFilters(parsed);
  // Video filters stack onto the Artists and Songs groups too: those keep only rows with a Video that passes them.
  const needFacts = wantVideos || groups.includes("artists") || (videoFilters && groups.includes("songs"));
  const facts = needFacts ? loadVideoFacts(db, env, parsed.artists.length > 0) : new Map<string, VideoFacts>();
  const artistWanted = parsed.artists.map(foldQuery);
  const videoOk = (f: VideoFacts | undefined) =>
    !!f &&
    (!parsed.available || f.available) &&
    (!parsed.unshared || !f.shared) &&
    (!parsed.fav || f.fav) &&
    (!parsed.types.length || (parsed.types as string[]).includes(f.type)) &&
    (!artistWanted.length || artistWanted.every((a) => f.artistKeys.some((k) => artistKeyMatches(k, a))));

  // ---- candidates
  const cands: Cand[] = [];
  const seen = new Set<string>();
  const take = (r: { kind: string; ref_id: string; text: string; text_folded: string }) => {
    const key = `${r.kind}\0${r.ref_id}`;
    if (seen.has(key)) return;
    seen.add(key);
    cands.push({ kind: r.kind, ref: r.ref_id, text: r.text, folded: r.text_folded });
  };
  if (bare) {
    const kinds: string[] = [];
    if (groups.includes("videos")) kinds.push("video", ...(parsed.fav ? ["chapter"] : []));
    if (groups.includes("songs")) kinds.push("song");
    if (groups.includes("artists")) kinds.push("artist");
    if (groups.includes("tracks")) kinds.push("track");
    if (groups.includes("albums")) kinds.push("album");
    for (const k of kinds) for (const r of db.query("SELECT kind, ref_id, text, text_folded FROM search WHERE kind = ?").all(k) as any[]) take(r);
  } else {
    const tokens = words(needle);
    if (tokens.length) {
      const match = `text_folded : (${tokens.map((t) => `"${t}"*`).join(" AND ")})`;
      // Word matches in any order come only from here, so the names are never cut off; lyric lines are capped.
      for (const r of db.query("SELECT kind, ref_id, text, text_folded FROM search WHERE search MATCH ? AND kind <> 'lyric'").all(match) as any[]) take(r);
      if (lyricsSearchable(needle))
        for (const r of db.query("SELECT kind, ref_id, text, text_folded FROM search WHERE search MATCH ? AND kind = 'lyric' LIMIT 5000").all(match) as any[]) take(r);
    }
    for (const r of db.query("SELECT kind, ref_id, text, text_folded FROM search WHERE kind <> 'lyric' AND instr(text_folded, ?) > 0").all(needle) as any[]) take(r);
  }

  // ---- score and bucket
  interface Scored { c: Cand; score: number; name: string }
  const buckets: Record<Group, Scored[]> = { songs: [], videos: [], artists: [], tracks: [], albums: [] };
  const lyricHit = new Map<string, { text: string; tier: number }>(); // song id -> first of its best matching lines
  const lyricOnlySongs = new Set<string>();
  const scoreOf = (c: Cand, penalty?: (i: number) => number) => (bare ? 2 : scoreSegments(c.folded, needle, penalty));

  const versionSong = new Map<string, string>();
  const lyricCands = cands.filter((c) => c.kind === "lyric");
  if (lyricCands.length && groups.includes("songs")) {
    try {
      const vs = new Set(lyricCands.map((c) => c.ref.split(":")[0]!));
      for (const r of db.query("SELECT id, song_id FROM version_all").all() as any[]) if (vs.has(r.id)) versionSong.set(r.id, r.song_id);
    } catch {}
  }

  for (const c of cands) {
    if (c.kind === "video" && wantVideos && !parsed.lyricsOnly) {
      const s = scoreOf(c, videoPenalty);
      if (s !== null && videoOk(facts.get(c.ref))) buckets.videos.push({ c, score: s, name: nameOf(c.text) });
    } else if (c.kind === "chapter" && wantVideos && !parsed.lyricsOnly) {
      const s = scoreOf(c);
      if (s === null) continue;
      const ch = db.query("SELECT video_id, favorited_at FROM chapter_full WHERE id = ?").get(c.ref) as { video_id: string; favorited_at: string | null } | null;
      if (!ch) continue;
      const f = facts.get(ch.video_id);
      // #fav on a Chapter row means the Chapter itself is a Favorite
      if (!videoOk(f && { ...f, fav: parsed.fav ? !!ch.favorited_at : f.fav })) continue;
      buckets.videos.push({ c, score: s, name: `${f!.title} ${nameOf(c.text)}` });
    } else if (c.kind === "artist" && groups.includes("artists") && !parsed.lyricsOnly) {
      const s = scoreOf(c);
      if (s !== null) buckets.artists.push({ c, score: s, name: nameOf(c.text) });
    } else if (c.kind === "song" && groups.includes("songs") && !parsed.lyricsOnly) {
      const s = scoreOf(c, songPenalty);
      if (s !== null) buckets.songs.push({ c, score: s, name: nameOf(c.text) });
    } else if (c.kind === "track" && groups.includes("tracks") && !parsed.lyricsOnly) {
      const s = scoreOf(c);
      if (s !== null) buckets.tracks.push({ c, score: s, name: nameOf(c.text) });
    } else if (c.kind === "album" && groups.includes("albums") && !parsed.lyricsOnly) {
      const s = scoreOf(c);
      if (s !== null) buckets.albums.push({ c, score: s, name: nameOf(c.text) });
    } else if (c.kind === "lyric" && groups.includes("songs") && !bare) {
      const s = scoreFolded(c.folded, needle);
      const songId = versionSong.get(c.ref.split(":")[0]!);
      if (s !== null && songId && !(lyricHit.get(songId)?.tier! <= tierOf(s))) lyricHit.set(songId, { text: c.text, tier: tierOf(s) });
    }
  }
  // Songs found by lyrics only (score 5); a Song found by name keeps its name score and also shows the line.
  const songIds = new Set(buckets.songs.map((b) => b.c.ref));
  for (const [songId, hit] of lyricHit) {
    if (songIds.has(songId)) continue;
    lyricOnlySongs.add(songId);
    buckets.songs.push({ c: { kind: "song", ref: songId, text: "", folded: "" }, score: LYRICS_ONLY_SCORE + hit.tier, name: "" });
  }

  // ---- row builders (only for the rows that survive the cap)
  const one = <T>(sql: string, ...p: any[]): T | null => {
    try {
      return db.query(sql).get(...p) as T | null;
    } catch {
      return null;
    }
  };
  const many = <T>(sql: string, ...p: any[]): T[] => {
    try {
      return db.query(sql).all(...p) as T[];
    } catch {
      return [];
    }
  };
  /** Videos performing a Song (songs.ts videosPerforming): its Song pointer opens at the start, a Chapter or Performance at its time. */
  const songVideos = (songId: string) => videosPerforming(db, songId).map((x) => ({ id: x.videoId, startS: x.pointed ? null : x.startS }));
  const build = (g: Group, b: Scored): SearchRow | null => {
    const c = b.c;
    if (g === "videos") {
      if (c.kind === "video") {
        const f = facts.get(c.ref)!;
        const songs = f.songId ? many<{ name: string }>("SELECT name FROM song_all WHERE id = ?", f.songId).map((s) => s.name) : [];
        return { kind: "video", id: f.id, title: f.title, type: f.type as any, durationS: f.durationS, available: f.available, songs, songSuggested: f.songSuggested };
      }
      const ch = one<{ id: string; video_id: string; start_s: number; title: string }>("SELECT id, video_id, start_s, title FROM chapter_full WHERE id = ?", c.ref);
      if (!ch) return null;
      const f = facts.get(ch.video_id)!;
      return { kind: "chapter", id: ch.id, videoId: ch.video_id, videoTitle: f.title, title: ch.title, startS: ch.start_s, available: f.available };
    }
    if (g === "artists") {
      const a = one<{ id: string; name: string; kind: string; n: number }>(
        "SELECT a.id, a.name, a.kind, (SELECT COUNT(*) FROM video_artist_full WHERE artist_id = a.id) n FROM artist_all a WHERE a.id = ?", c.ref);
      return a ? { kind: "artist", id: a.id, name: a.name, local: a.kind === "local", proposed: a.kind === "proposed", videoCount: a.n } : null;
    }
    if (g === "songs") {
      const s = one<{ id: string; name: string; english_name: string | null; is_hidden: number; kind: string }>("SELECT id, name, english_name, is_hidden, kind FROM song_all WHERE id = ?", c.ref);
      if (!s) return null;
      const videos = songVideos(s.id).filter((x) => !videoFilters || videoOk(facts.get(x.id)));
      return { kind: "song", id: s.id, name: s.name, englishName: s.english_name, hidden: !!s.is_hidden, local: s.kind === "local", proposed: s.kind === "proposed", viaLyrics: lyricOnlySongs.has(s.id), lyric: lyricHit.get(s.id)?.text ?? null, videos };
    }
    if (g === "tracks") {
      const t = one<{ id: string; name: string; album_id: string; song_id: string | null; version_id: string | null }>("SELECT id, name, album_id, song_id, version_id FROM archive_track WHERE id = ?", c.ref);
      if (!t) return null;
      const album = one<{ name: string; artist_id: string }>("SELECT name, artist_id FROM archive_album WHERE id = ?", t.album_id);
      let by = many<{ name: string }>(
        "SELECT ar.name FROM archive_track_artist ta JOIN archive_artist ar ON ar.id = ta.artist_id WHERE ta.track_id = ? ORDER BY ta.position", t.id).map((x) => x.name);
      if (!by.length && album) by = many<{ name: string }>("SELECT name FROM archive_artist WHERE id = ?", album.artist_id).map((x) => x.name);
      return { kind: "track", id: t.id, name: t.name, album: album?.name ?? null, by, songId: t.song_id, versionId: t.version_id };
    }
    const a = one<{ id: string; name: string; release_year: number | null; artist_id: string }>("SELECT id, name, release_year, artist_id FROM archive_album WHERE id = ?", c.ref);
    if (!a) return null;
    const by = one<{ name: string }>("SELECT name FROM archive_artist WHERE id = ?", a.artist_id);
    return { kind: "album", id: a.id, name: a.name, year: a.release_year, by: by?.name ?? null };
  };

  const labels: Record<Group, string> = { songs: "Songs", videos: "Videos", artists: "Artists", tracks: "Tracks", albums: "Albums" };
  const out: SearchGroup[] = [];
  for (const g of groups) {
    let list = buckets[g];
    if (g === "songs" && videoFilters) {
      // Songs narrowed by Video filters: only those performed (Song pointer or Chapter) by a Video that passes them.
      const ok = new Set<string>();
      for (const r of many<{ video_id: string; song_id: string }>("SELECT id AS video_id, song_id FROM video_full WHERE song_id IS NOT NULL UNION ALL SELECT video_id, song_id FROM chapter_full WHERE song_id IS NOT NULL"))
        if (videoOk(facts.get(r.video_id))) ok.add(r.song_id);
      list = list.filter((b) => ok.has(b.c.ref));
    }
    if (g === "artists" && videoFilters) {
      // Artists narrowed by Video filters: only those with a Video that passes them.
      const ok = new Set<string>();
      for (const r of db.query("SELECT video_id, artist_id FROM video_artist_full").all() as { video_id: string; artist_id: string }[])
        if (videoOk(facts.get(r.video_id))) ok.add(r.artist_id);
      list = list.filter((b) => ok.has(b.c.ref));
    }
    if (!list.length) continue;
    list.sort((x, y) => x.score - y.score || x.name.localeCompare(y.name));
    const rows: SearchRow[] = [];
    for (const b of list) {
      if (rows.length >= cap) break;
      const row = build(g, b);
      if (row) rows.push(row);
    }
    out.push({ key: g, label: labels[g], total: list.length, rows });
  }
  return { needle, groups: out, ms: Math.round((performance.now() - t0) * 100) / 100, parsed };
}
