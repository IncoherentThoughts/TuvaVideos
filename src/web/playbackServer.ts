// The web Player's PlaybackServer (src/shared/playback/ports.ts): the session's server calls on the same-origin
// client. A negative Copy id is a Home Server Copy, routed to `/home/…` (home-server-spec 6).

import { copyRoutes, liveRoute } from "../shared/copies";
import { readBusy } from "../shared/liveQuality";
import type { PlaybackServer } from "../shared/playback/ports";
import { awaitCopy } from "../shared/prepare";
import type { CopyDto } from "../shared/types";
import { api } from "./data";

const routes = (id: number) => copyRoutes(id < 0 ? { id, homeId: -id } : { id });

export const webPlaybackServer: PlaybackServer = {
  fileUrl: (copyId) => routes(copyId).file,
  // the Home Server's health, now (home-server-spec 9); also tells the Home menu and the grid (`api.pingHome`)
  home: () => api.pingHome().then((st) => ({ connected: st.connected, server: st.server ?? null })),
  keyframes: (copyId) => api.keyframes(routes(copyId).keyframes),
  saveResume: (w, leaving) => {
    const url = `/api/videos/${w.videoId}/resume`;
    const body = JSON.stringify({ resumeS: w.resumeS, copyId: w.copyId });
    try {
      if (leaving && navigator.sendBeacon) navigator.sendBeacon(url, new Blob([body], { type: "application/json" }));
      else void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
    } catch {}
  },
  // after a media error (prepareFallbacks: the file is asked): its first byte; no answer is an outage, a 503 a Fallback not made or a drive hiccup
  fileStatus: async (copyId) => {
    const res = await fetch(routes(copyId).file, { headers: { range: "bytes=0-0" } }).catch(() => null);
    void res?.body?.cancel();
    return res ? res.status : null;
  },
  copyInfo: (copyId) => fetch(routes(copyId).info).then((x) => x.json() as Promise<CopyDto>).catch(() => null),
  // a Live stream's playlist (home-server-spec 7.2): made, busy (`503 {error:"busy"}`), or refused with the server's reason
  live: async (copyId, q) => {
    const res = await fetch(liveRoute(copyId < 0 ? { id: copyId, homeId: -copyId } : { id: copyId }, q)).catch(() => null);
    const body = res && !res.ok ? await res.json().catch(() => null) : null;
    void (res?.ok ? res.body?.cancel() : null);
    const holders = res ? readBusy(res.status, body) : null;
    if (holders) return { status: "busy", holders };
    if (!res?.ok) return { status: "refused", reason: (body as { error?: string } | null)?.error ?? "no answer" };
    return { status: "ok" };
  },
  // a Fallback being made (spec 3.4): the overlay shows while `awaitCopy` polls
  prepare: (copyId, w) =>
    awaitCopy(copyId < 0 ? { id: copyId, homeId: -copyId } : copyId, {
      fetch: (url, init) => fetch(url, init),
      sleep: w.sleep,
      cancelled: w.cancelled,
      onProgress: w.onProgress,
    }),
};
