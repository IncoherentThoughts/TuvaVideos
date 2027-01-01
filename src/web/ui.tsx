// Shared presentational pieces: Tag, AvailabilityIcon, FavoriteBadge, Thumbnail (poster / strip frame).
import { useState } from "preact/hooks";
import type { ArtistRef, VideoDto } from "../shared/types";
import { tileForTime } from "../server/stripGeometry";
import { isOnHome } from "../shared/presence";

export function fmtDuration(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return "";
  const t = Math.round(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

/** `1080p`, `4K`: shared with the Playback session's Copy messages (#281). */
export { resolutionLabel } from "../shared/playback/copyMessages";

/** Quality of a frame size, by its short side (a 1080x1920 portrait Video is 1080p, as YouTube labels it); `tier` picks the tag colour. */
export function quality(width: number | null | undefined, height: number | null | undefined): { label: string; tier: "uhd" | "fhd" | "hd" | "sd" | "low" } | null {
  const side = width && height ? Math.min(width, height) : height;
  if (!side) return null;
  if (side >= 2000) return { label: "4K", tier: "uhd" };
  const tier = side >= 1000 ? "fhd" : side >= 700 ? "hd" : side >= 460 ? "sd" : "low";
  return { label: `${side}p`, tier };
}

/** The small second row under a card's Tags: quality, and the Copy count when there is more than one. */
export function SpecTags({ video }: { video: Pick<VideoDto, "width" | "height" | "copies"> }) {
  const q = quality(video.width, video.height);
  const n = video.copies.length;
  if (!q && n < 2) return null;
  return (
    <div class="tags spec">
      {q && <span class={`tag q-${q.tier}`} title={video.width && video.height ? `${video.width}×${video.height}` : undefined}>{q.label}</span>}
      {n > 1 && <span class="tag copies">{n} copies</span>}
    </div>
  );
}

/** Artists hash to a tag slot (t1..t8). */
export function artistSlot(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return (h % 8) + 1;
}

export function TypeTag({ type, suggested }: { type: string; suggested?: boolean }) {
  return <span class={`tag type-${type}${suggested ? " sug" : ""}`}>{type}</span>;
}

export function artistTitle(artist: ArtistRef): string | undefined {
  return artist.suggested ? "Suggested Artist (from the title): confirm it on Now playing" : artist.local ? "Local Artist" : artist.proposed ? PROPOSED_TITLE : undefined;
}

const PROPOSED_TITLE = "Proposed: a Video Editor's row, not yet in the archive (never on the lyrics website)";

/** The Proposed mark (sharing-spec §7.5): wherever a Proposed Song, Version or Artist's name appears. `tag` = inside a tag. */
export function ProposedMark({ tag }: { tag?: boolean } = {}) {
  return tag ? (
    <i class="sugmark propmark" title={PROPOSED_TITLE}>proposed</i>
  ) : (
    <span class="localmark propmark" title={PROPOSED_TITLE}>
      proposed
    </span>
  );
}

export function ArtistTag({ artist }: { artist: ArtistRef }) {
  return (
    <span class={`tag${artist.suggested ? " sug" : ""}`} style={{ "--c": `var(--t${artistSlot(artist.name)})` }} title={artistTitle(artist)}>
      <span class="nm">{artist.name}</span>
      {artist.proposed && <ProposedMark tag />}
      {artist.suggested && <i class="sugmark">suggested</i>}
    </span>
  );
}

/** The linked Song as a tag; dashed with a "suggested" mark while the link is only Suggested. */
export function SongTag({ video }: { video: Pick<VideoDto, "song" | "songSuggested"> }) {
  const s = video.song;
  if (!s) return null;
  return (
    <span class={`tag song${video.songSuggested ? " sug" : ""}`} title={video.songSuggested ? `Suggested Song: ${s.name ?? "unknown"} (confirm it on Now playing)` : `Song: ${s.name ?? "unknown"}`}>
      <span class="nm">{s.name ?? "unknown song"}</span>
      {s.proposed && <ProposedMark tag />}
      {video.songSuggested && <i class="sugmark">suggested</i>}
    </span>
  );
}

/** Type, Song and Artist tags. At most `maxArtists` confirmed Artist tags (3 by default, on every list screen); the rest
 *  fold into one "+n" tag whose hover names them. Suggested Artists (the server lists them after the confirmed ones) get
 *  the same treatment with their own, tighter cap: at most `maxSuggested` shown, the rest fold into a dashed "+n suggested"
 *  tag. Now playing's header shows every Artist through its own chip editor. */
export const MAX_ARTIST_TAGS = 3;
export const MAX_SUGGESTED_ARTIST_TAGS = 1;
export function Tags({ video, maxArtists = MAX_ARTIST_TAGS, maxSuggested = MAX_SUGGESTED_ARTIST_TAGS }: {
  video: Pick<VideoDto, "type" | "artists" | "song" | "songSuggested">; maxArtists?: number; maxSuggested?: number;
}) {
  const confirmed = video.artists.filter((a) => !a.suggested);
  const suggested = video.artists.filter((a) => a.suggested);
  const shown = confirmed.slice(0, maxArtists);
  const rest = confirmed.slice(maxArtists);
  const shownSug = suggested.slice(0, maxSuggested);
  const restSug = suggested.slice(maxSuggested);
  return (
    <div class="tags">
      <TypeTag type={video.type} />
      <SongTag video={video} />
      {shown.map((a) => (
        <ArtistTag key={a.id} artist={a} />
      ))}
      {rest.length > 0 && (
        <span class="tag more" title={rest.map((a) => a.name).join(", ")}>
          +{rest.length}
        </span>
      )}
      {shownSug.map((a) => (
        <ArtistTag key={a.id} artist={a} />
      ))}
      {restSug.length > 0 && (
        <span class="tag more sug" title={`Suggested Artists (from the title): ${restSug.map((a) => a.name).join(", ")} — confirm them on Now playing`}>
          +{restSug.length}
          <i class="sugmark">suggested</i>
        </span>
      )}
    </div>
  );
}

export function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}
export function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}
export function StarIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.9l-5.3 2.8 1.1-5.9-4.3-4.1 5.9-.8z" />
    </svg>
  );
}
export function ChevronDownIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}
export function NoteIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M9 18V5l11-2v13" />
      <circle cx="6.5" cy="18" r="2.5" />
      <circle cx="17.5" cy="16" r="2.5" />
    </svg>
  );
}
export function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M7 4.5v15l12-7.5z" />
    </svg>
  );
}
export function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M8 5v14M16 5v14" />
    </svg>
  );
}

export const TRASH = (
  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 6h18" />
    <path d="M8 6V4h8v2" />
    <path d="M6 6l1 14h10l1-14" />
    <path d="M10 10v6M14 10v6" />
  </svg>
);

const STAR = (
  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round">
    <path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.9l-5.3 2.8 1.1-5.9-4.3-4.1 5.9-.8z" />
  </svg>
);
const LAPTOP = (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="3" y="5" width="18" height="12" rx="2" />
    <path d="M1 20h22" />
  </svg>
);
const DRIVE = (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M3 15h18" />
    <circle cx="17.5" cy="17.5" r="0.9" fill="currentColor" stroke="none" />
  </svg>
);

export function FavoriteBadge({ off }: { off?: boolean } = {}) {
  return (
    <span class={`fav${off ? " off" : ""}`} title={off ? "Not a Favorite" : "Favorite"}>
      {STAR}
    </span>
  );
}

export { LAPTOP as LaptopIcon, DRIVE as DriveIcon };

/** Laptop (green) for a local Copy, drive (blue) for an external one, dashed grey drive when unavailable. Icons only. */
export function AvailabilityIcon({ availability }: { availability: "local" | "external" | null }) {
  const cls = availability ?? "none";
  const title = availability === "local" ? "On this laptop" : availability === "external" ? "On the external drive" : "No Copy mounted";
  return (
    <span class={`avail ${cls}`} title={title}>
      {availability === "local" ? LAPTOP : DRIVE}
    </span>
  );
}

/** home-server-spec §5.2: the server mark in the corner of a Video On the Home Server (where §7.1's mark would be). */
export function HomeMark({ server }: { server: string | null | undefined }) {
  const title = `On the Home Server${server ? ` (${server})` : ""}`;
  return (
    <span class="home-mark" title={title} aria-label={title}>
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="7" rx="1.5" />
        <rect x="3" y="13" width="18" height="7" rx="1.5" />
        <path d="M7 7.5h.01M7 16.5h.01" />
      </svg>
    </span>
  );
}

/** Where a Video plays from, as one icon: this Mac's drive (AvailabilityIcon), or the Home Server (§5.2). */
export function WhereIcon({ video }: { video: Pick<VideoDto, "availability" | "available" | "home" | "homeOnly" | "copies"> }) {
  return isOnHome(video) ? <HomeMark server={video.home?.server} /> : <AvailabilityIcon availability={video.availability} />;
}

/** §7.1: the one small download mark in a Not on this machine card's corner. */
export function NotHereMark() {
  return (
    <span class="nothere-mark" title="Not on this machine" aria-label="Not on this machine">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3v12" />
        <path d="M7 10l5 5 5-5" />
        <path d="M4 21h16" />
      </svg>
    </span>
  );
}

export const UNSHARED_TITLE = "Unshared: on this machine only, not in the Shared data";

/** #158: the one corner mark of an Unshared Video's card when the library also holds Shared Videos. */
export function UnsharedMark() {
  return (
    <span class="unshared-mark" title={UNSHARED_TITLE} aria-label={UNSHARED_TITLE}>
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M7 18h10a4 4 0 0 0 .9-7.9A6 6 0 0 0 6.3 9.2 4.5 4.5 0 0 0 7 18z" />
        <path d="M3 3l18 18" />
      </svg>
      Unshared
    </span>
  );
}

/** A placeholder tint from a Video id: its last 8 hex digits (a legacy id keeps its old integer's tint). */
export const phColor = (id: string) => `var(--t${((parseInt(id.slice(-8), 16) || 0) % 8) + 1})`;

/** Poster for a Video; a tinted placeholder when no Thumbnail has been generated or it fails to load. */
export function Poster({ video, dur }: { video: Pick<VideoDto, "id" | "thumbnail" | "available" | "durationS" | "home" | "homeOnly">; dur?: boolean }) {
  const [failed, setFailed] = useState(false);
  const has = !!video.thumbnail && !failed;
  // home-server-spec §5.2: On the Home Server is not greyed
  const lit = video.available || video.homeOnly || !!video.home?.copies;
  return (
    <div class={`thumb${has ? "" : " ph"}${lit ? "" : " unavail"}`} style={has ? undefined : { "--ph": phColor(video.id) }}>
      {has && <img src={video.thumbnail!.poster} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />}
      {dur && video.durationS != null && <span class="dur">{fmtDuration(video.durationS)}</span>}
    </div>
  );
}

/** The scrub-strip frame at time `t` (CSS sprite from the geometry the API reports); falls back to the poster. */
export function StripFrame({ video, t }: { video: VideoDto; t: number }) {
  const strip = video.thumbnail?.strip;
  if (!strip || !video.durationS) return <Poster video={video} />;
  const tile = tileForTime(t, video.durationS, { frames: strip.frames, columns: strip.columns, rows: strip.rows });
  const x = strip.columns > 1 ? (tile.column / (strip.columns - 1)) * 100 : 0;
  const y = strip.rows > 1 ? (tile.row / (strip.rows - 1)) * 100 : 0;
  return (
    <div class={`thumb${video.available ? "" : " unavail"}`}>
      <div
        class="frame"
        style={{ backgroundImage: `url(${strip.url})`, backgroundSize: `${strip.columns * 100}% ${strip.rows * 100}%`, backgroundPosition: `${x}% ${y}%` }}
      />
    </div>
  );
}

/** The loop arrows of the Repeat button, also the Chapter loop's mark on its card. */
export const REPEAT_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="m17 2 4 4-4 4" />
    <path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4" />
    <path d="M21 13v1a4 4 0 0 1-4 4H3" />
  </svg>
);

/** Send to TV: a TV with a play triangle. */
export function TvIcon() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="2.5" y="4" width="19" height="13" rx="2" />
      <path d="M8 21h8M10.2 7.8v5.4l4.6-2.7z" />
    </svg>
  );
}
