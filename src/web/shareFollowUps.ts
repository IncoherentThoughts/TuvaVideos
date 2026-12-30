// Sends the edits made while a Video was being shared (#327; docs/sharing-spec.md §6.6): each is an ordinary write of
// the now Shared Video, with history. The companion Shelved them already (src/server/shareEdits.ts); one that reaches the
// archive leaves the shelf, one that does not (offline, a conflict, a Local Song) stays there to be copied back. No DOM,
// like sharing.ts.
import { callWrite, type RpcClient } from "../shared/archive";
import type { ShareFollowUp } from "../shared/share";
import type { ChapterDto, VideoDto } from "../shared/types";
import { archiveCall, kindsNeeded, NOTHING_TO_CHANGE, type Kinds, type LinkOp } from "./writeOps";

async function read<T>(base: string, path: string): Promise<T> {
  const r = await fetch(`${base}${path}`);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return (await r.json()) as T;
}

async function linkOp(base: string, videoId: string, op: ShareFollowUp["op"]): Promise<LinkOp | null> {
  if (op.kind === "video.update") return op;
  if (op.kind === "artists.set") return op;
  if (op.kind === "chapter.add") return { kind: "chapter.add", chapter: op.chapter };
  const chapter = (await read<ChapterDto[]>(base, `/api/videos/${videoId}/chapters`)).find((c) => c.id === op.chapterId);
  if (!chapter) return null;
  return op.kind === "chapter.update" ? { kind: op.kind, chapter, patch: op.patch } : { kind: op.kind, chapter };
}

async function send(rpc: RpcClient, base: string, f: ShareFollowUp): Promise<void> {
  const op = await linkOp(base, f.videoId, f.op);
  if (!op) throw new Error("its Chapter is not in the Shared data");
  const video = await read<VideoDto>(base, `/api/videos/${f.videoId}`); // fresh each time: the stamp moves per write
  const need = kindsNeeded(video, op);
  const q = new URLSearchParams({ songs: need.songs.join(","), versions: need.versions.join(","), artists: need.artists.join(",") });
  const spec = archiveCall(video, op, await read<Kinds>(base, `/api/kinds?${q}`), { newId: f.op.kind === "chapter.add" ? f.op.chapterId : undefined });
  if ("refused" in spec) {
    if (spec.refused !== NOTHING_TO_CHANGE) throw new Error(spec.refused);
  } else {
    const out = await callWrite(rpc, spec.fn, spec.args as never);
    if (!out.ok) throw new Error(out.error.message || out.error.word);
    const r = await fetch(`${base}/api/cache/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(out.value) });
    if (!r.ok) throw new Error(`the Local copy refused the result (${r.status})`);
  }
  // The star is this machine's, not the archive's (§2.3).
  if (f.op.kind === "chapter.add" && f.op.favoritedAt) {
    await fetch(`${base}/api/chapters/${f.op.chapterId}/favorite`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ favorite: true }) });
  }
}

export async function sendShareFollowUps(rpc: RpcClient, base: string, followUps: ShareFollowUp[]): Promise<void> {
  for (const f of followUps) {
    try {
      await send(rpc, base, f);
      if (f.shelvedId != null) await fetch(`${base}/api/shelved/${f.shelvedId}`, { method: "DELETE" });
    } catch (e) {
      console.warn(`share: an edit of Video ${f.videoId} was not sent (${f.op.kind}): ${(e as Error).message}`);
    }
  }
}
