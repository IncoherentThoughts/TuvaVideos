// Edit history as the browser reads it (docs/sharing-spec.md §3.6, §4.7, §4.8, §7.4; ticket #147): the rows of
// `video_edit_history` in the Local copy as DTOs, grouped into the writes that made them, and the Shelved edits the
// drawer lists. Pure: the companion's reads are src/server/editHistory.ts, the inversion table is writeOps.ts.
import { isUuid } from "./ids";
import type { DiffRow } from "./shelvedDiff";

/** One `video_edit_history` row (`GET /api/videos/:id/history`, `GET /api/edits`). Values are decoded JSON. */
export interface HistoryEntry {
  id: string;
  videoId: string | null;
  /** The Video's title now (the Edits view lists many Videos); null when the Video is gone. */
  videoTitle: string | null;
  targetType: string;
  targetId: string | null;
  editorId: string | null;
  eventType: string;
  fieldName: string | null;
  oldValue: unknown;
  newValue: unknown;
  description: string;
  /** Names of the Artists whose ids the values mention (the companion's lookup); an id missing here is unknown. */
  artistNames?: Record<string, string>;
  /** The row this one undoes (§4.7). */
  reverses: string | null;
  /** The newest row that undoes this one, if any. */
  reversedBy: string | null;
  /** For `chapter.rejected` / `artist_link.rejected`: the rejection row an undo unrejects, while it is still held. */
  rejectionId: string | null;
  createdAt: string;
}

/** `GET /api/edits`: a page of the library's history, newest first, and the filter choices. */
export interface EditsPage {
  entries: HistoryEntry[];
  editors: string[];
  /** `created_at` of the last entry when more are older (pass as `before`). */
  next: string | null;
}

/** A write as the archive made it: the Edits one call filed (same Video, editor and transaction time). */
export interface WriteGroup {
  key: string;
  videoId: string | null;
  videoTitle: string | null;
  editorId: string | null;
  createdAt: string;
  entries: HistoryEntry[];
}

/**
 * Groups history rows into writes, keeping the input's order (newest first). One call's Edits share the Video, the
 * editor and `created_at` (Postgres `now()` is the transaction's time), and arrive next to each other.
 */
export function groupWrites(entries: HistoryEntry[]): WriteGroup[] {
  const out: WriteGroup[] = [];
  for (const e of entries) {
    const key = `${e.videoId ?? ""}|${e.editorId ?? ""}|${e.createdAt}`;
    const last = out[out.length - 1];
    if (last && last.key === key) last.entries.push(e);
    else out.push({ key, videoId: e.videoId, videoTitle: e.videoTitle, editorId: e.editorId, createdAt: e.createdAt, entries: [e] });
  }
  return out;
}

/** Who made an Edit. The Local copy holds no editor names (§4.9's amendment), so: you, or another Video Editor. */
export const editorLabel = (editorId: string | null, me: string | null): string =>
  !editorId ? "Unknown editor" : me && editorId === me ? "You" : `Video Editor ${editorId.slice(0, 8)}`;

/** The event families the Edits view filters by (`type`). */
export const EVENT_FILTERS: { value: string; label: string }[] = [
  { value: "", label: "All edits" },
  { value: "video.", label: "Video" },
  { value: "chapter.", label: "Chapters" },
  { value: "artists.|artist_link.", label: "Artists" },
  { value: "proposed.", label: "Proposed rows" },
  { value: "exposure.", label: "Exposure" },
];

/** The Edits view's filters as its address holds them: `/edits?editor=<id>&type=<event family>`. "" is no filter. */
export interface EditsFilters {
  editor: string;
  type: string;
}

export function parseEditsSearch(search: string): EditsFilters {
  const p = new URLSearchParams(search);
  const editor = p.get("editor") ?? "";
  const type = p.get("type") ?? "";
  return { editor: isUuid(editor) ? editor : "", type: EVENT_FILTERS.some((f) => f.value === type) ? type : "" };
}

/** Query string (with leading `?`, or empty) holding only the set filters. */
export function editsQuery({ editor, type }: EditsFilters): string {
  const p = new URLSearchParams();
  if (editor) p.set("editor", editor);
  if (type) p.set("type", type);
  const s = p.toString();
  return s ? `?${s}` : "";
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const UNKNOWN_ARTIST = "(unknown Artist)";

/** Every id-shaped string in a value or text (what the companion looks names up for). */
export function uuidsIn(v: unknown, out = new Set<string>()): Set<string> {
  if (typeof v === "string") for (const m of v.match(UUID) ?? []) out.add(m.toLowerCase());
  else if (Array.isArray(v)) for (const x of v) uuidsIn(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) uuidsIn(x, out);
  return out;
}

/** Text with every id in it as its Artist's name, or "(unknown Artist)": never a UUID. */
export const withoutIds = (text: string, names?: Record<string, string>): string => text.replace(UUID, (m) => names?.[m.toLowerCase()] ?? UNKNOWN_ARTIST);

/** A stored value as a short string for the list. `names` resolves Artist ids; an id with no name reads "(unknown Artist)". */
export function showValue(v: unknown, names?: Record<string, string>): string {
  if (v == null || v === "") return "—";
  if (typeof v === "string") return withoutIds(v, names);
  if (Array.isArray(v)) return v.map((x) => showValue(x, names)).join(", ") || "—";
  const o = v as { name?: unknown; id?: unknown; title?: unknown };
  if (typeof v === "object") {
    if (o.name != null && o.name !== "") return withoutIds(String(o.name), names);
    if ("title" in o) return String(o.title) || "untitled";
    if (typeof o.id === "string") return withoutIds(o.id, names);
  }
  return withoutIds(JSON.stringify(v), names);
}

/** A description as the list shows it: ids as names, and a "x → x" that changes nothing as just "x". */
export const describe = (text: string, names?: Record<string, string>): string =>
  withoutIds(text, names).replace(/([^\s→][^→]*?)\s*→\s*(?=\1(?:[\s,;.)]|$))\1/g, "$1");

/** What an entry's change line says, or null when there is nothing to say (ids, an unchanged value, a description that already says it). */
export function changeText(e: HistoryEntry): string | null {
  if (!e.fieldName || (e.oldValue == null && e.newValue == null) || e.description.includes("→")) return null;
  if (e.fieldName === "song_id" || e.fieldName === "version_id" || e.fieldName === "artist_id") return null; // ids say nothing
  const before = showValue(e.oldValue, e.artistNames), after = showValue(e.newValue, e.artistNames);
  if (before === after) return null; // nothing changed: no "x → x"
  if (before === "—") return after; // set from nothing: just the new value, not "— → x"
  if (after === "—") return `cleared (was ${before})`;
  return `${before} → ${after}`;
}

/** A history value as SQLite holds it (strings raw, numbers as numbers, objects and arrays as JSON text) decoded. */
export function decodeValue(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? null;
  const t = raw.trimStart();
  if (t.startsWith("{") || t.startsWith("[") || t.startsWith('"')) {
    try {
      const v = JSON.parse(raw);
      return typeof v === "string" && v !== raw ? decodeValue(v) : v;
    } catch {}
  }
  return raw;
}

// ---------------------------------------------------------------------------------------------------------------
// Shelved edits (§2.3, §7.4)
// ---------------------------------------------------------------------------------------------------------------

/** One Shelved edit as the drawer lists it: the kept values, with the names of what they point at. */
export interface ShelvedItem {
  id: number;
  videoId: string;
  videoTitle: string;
  shared: boolean;
  shelvedAt: string;
  kind: "title" | "type" | "song" | "artists" | "chapter";
  /** The values, as `shelved_edit.payload` keeps them. */
  payload: Record<string, unknown>;
  /** One line: what this edit was. */
  summary: string;
  /** The kept value (red) against what the Video says now (green), #157. */
  diff: DiffRow;
  /** Whether the user had opened a drawer showing it (#159), as read before this opening stamps it: the drawer marks the new ones. */
  seen: boolean;
}

/**
 * Whether a Video has Shelved edits the user has not looked at (#159), given `GET /api/shelved/unseen`'s list or the
 * Set `useUnseenShelved()` (src/web/History.tsx) keeps of it. The Video page highlights its State button and Shelved
 * marker on this; a grid card's dot is one line on it.
 */
export const hasUnseenShelved = (unseen: ReadonlySet<string> | readonly string[], videoId: string): boolean =>
  Array.isArray(unseen) ? unseen.includes(videoId) : (unseen as ReadonlySet<string>).has(videoId);

/** The Videos among drawer items that still have an unseen Shelved edit. */
export const unseenVideoIds = (items: readonly Pick<ShelvedItem, "videoId" | "seen">[]): Set<string> =>
  new Set(items.filter((i) => !i.seen).map((i) => i.videoId));
