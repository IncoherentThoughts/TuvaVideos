import { useEffect, useMemo, useState } from "preact/hooks";
import { libraryQuery, defaultLibraryState } from "../shared/libraryView";
import {
  ARTIST_KINDS, ARTIST_SORTS, artistTotals, artistsQuery, naturalDir, parseArtistsSearch, viewArtists, type ArtistSort, type ArtistsState,
} from "../shared/listView";
import type { ArtistDto, VideoDto } from "../shared/types";
import { NameFilter, SortControls } from "./ListControls";
import { api, apiError, loadArtists, reloadAll, useStore } from "./data";
import { RowActions, useRowRoles } from "./ProposedRows";
import { focusOnMount } from "./focus";
import { navigate } from "./router";
import { useRestoreScroll } from "./scrollKeep";
import { sortKeysOf } from "./sortHold";
import { Poster, ProposedMark } from "./ui";
import { useWindowed } from "./windowed";

const SORT_LABEL: Record<ArtistSort, string> = { views: "Views", added: "Date added", name: "Name", duration: "Duration", played: "Last played", videos: "Videos" };
const KIND_LABEL = { all: "All", archive: "Archive", local: "Local" } as const;

/** Click the name of a Local Artist to fix its spelling; Enter saves, Esc cancels. */
function NameField({ a }: { a: ArtistDto }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(a.name);
  const [err, setErr] = useState<string | null>(null);
  if (!a.local) return <span class="nm-text">{a.name}</span>;
  if (!editing)
    return (
      <button
        class="nm-text editable"
        title="Click to rename this Local Artist"
        onClick={(e) => {
          e.stopPropagation();
          setText(a.name);
          setErr(null);
          setEditing(true);
        }}
      >
        {a.name}
      </button>
    );
  const save = async () => {
    const t = text.trim();
    if (!t || t === a.name) return setEditing(false);
    try {
      await api.renameArtist(a.id, t);
      await Promise.all([loadArtists(), reloadAll()]);
      setEditing(false);
    } catch (e) {
      setErr(apiError(e));
    }
  };
  return (
    <span class="nm-edit" onClick={(e) => e.stopPropagation()}>
      <input
        class="nm-in"
        ref={focusOnMount}
        value={text}
        aria-label="Artist name"
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
        onFocus={(e) => (e.target as HTMLInputElement).select()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") (e.preventDefault(), void save());
          else if (e.key === "Escape") (e.preventDefault(), setEditing(false));
        }}
        onBlur={() => void save()}
      />
      {err && <span class="edit-err" role="alert">{err}</span>}
    </span>
  );
}

function ArtistCard({ a, poster, views, open, setOpen }: { a: ArtistDto; poster: VideoDto | undefined; views: number; open: boolean; setOpen: (v: boolean) => void }) {
  const roles = useRowRoles();
  const go = () => navigate(`/${libraryQuery({ ...defaultLibraryState(), artists: [a.name] })}`);
  return (
    <div
      class="card artcard"
      data-item=""
      data-id={a.id}
      tabIndex={0}
      role="link"
      onClick={go}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && e.key === "Enter") go();
      }}
    >
      {poster ? <Poster video={poster} /> : <div class="thumb ph" />}
      <div class="ttl">
        <NameField a={a} />
        {a.local && <span class="tag local" title="Created here; the archive has no row for this Artist">local</span>}
        {a.proposed && <ProposedMark />}
      </div>
      <div class="meta">
        <span>{a.videoCount} Video{a.videoCount === 1 ? "" : "s"}</span>
        <span>{views} view{views === 1 ? "" : "s"}</span>
      </div>
      <div class="acts">
        {/* Repoint replaces merge (sharing-spec §4.6); the Proposed and Expose controls by role (§7.5). Read on open. */}
        {open ? (
          <RowActions table="artist" id={a.id} compact onChanged={() => void reloadAll()} />
        ) : (
          (a.local || roles.propose || roles.expose) && (
            <button
              class="btn small"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(true);
              }}
            >
              {a.local ? "repoint…" : "actions…"}
            </button>
          )
        )}
      </div>
    </div>
  );
}

export function Artists({ search }: { search: string }) {
  const { artists, videos } = useStore();
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => void loadArtists(), []);
  const st = useMemo(() => parseArtistsSearch(search), [search]);
  // Most sorts add up the Videos, so the grid waits for them as well as for the Artists.
  const ready = artists !== null && videos !== null;
  const shown = useMemo(() => (artists && videos ? viewArtists(artists, st, videos, sortKeysOf) : []), [artists, videos, st]);
  const byId = useMemo(() => new Map((videos ?? []).map((v) => [v.id, v])), [videos]);
  const totals = useMemo(() => artistTotals(videos ?? []), [videos]);
  const { limit, sentinel } = useWindowed(search, shown.length);
  useRestoreScroll(ready);
  const go = (patch: Partial<ArtistsState>) => navigate(`/artists${artistsQuery({ ...st, ...patch })}`, { replace: true });
  return (
    <div class="page">
      <div class="controls" role="toolbar" aria-label="Artist filters">
        <span class="cgroup" role="group">
          {ARTIST_KINDS.map((k) => (
            <button key={k} class={`chip${st.kind === k ? " on" : ""}`} aria-pressed={st.kind === k} onClick={() => go({ kind: k })} title={k === "archive" ? "Artists from the archive" : k === "local" ? "Local Artists, created here" : undefined}>
              {KIND_LABEL[k]}
            </button>
          ))}
        </span>
        <span class="sep" />
        <NameFilter value={st.q} onChange={(q) => go({ q })} placeholder="Filter by name" label="Filter Artists by name" />
        <span class="sep" />
        <SortControls sorts={ARTIST_SORTS} labels={SORT_LABEL} sort={st.sort} dir={st.dir} onSort={(sort) => go({ sort, dir: naturalDir(sort) })} onDir={(dir) => go({ dir })} />
        <span class="cend">
          <span class="count">{ready ? `${shown.length} of ${artists.length} Artist${artists.length === 1 ? "" : "s"}` : "loading…"}</span>
        </span>
      </div>
      {artists && artists.length === 0 && (
        <div class="empty-state">No Artists are assigned to a Video yet. Artists are set from the Now playing header (ticket #24) or arrive with the archive import.</div>
      )}
      {ready && artists.length > 0 && shown.length === 0 && (
        <div class="empty-state">
          No Artists match these filters.{" "}
          <button class="linkbtn" onClick={() => navigate("/artists", { replace: true })}>Clear them</button>
        </div>
      )}
      <div class="wall">
        {shown.slice(0, limit).map((a) => (
          <ArtistCard
            key={a.id}
            a={a}
            poster={a.posterVideoId != null ? byId.get(a.posterVideoId) : undefined}
            views={totals.get(a.id)?.views ?? 0}
            open={openId === a.id}
            setOpen={(v) => setOpenId(v ? a.id : null)}
          />
        ))}
      </div>
      <div ref={sentinel} class="wall-more" aria-hidden="true" />
    </div>
  );
}
