// The web Player's PlaybackServer (src/shared/playback/ports.ts): the session's server calls on the same-origin
// client. A negative Copy id is a Home Server Copy, routed to `/home/…` (home-server-spec 6).

import { copyRoutes } from "../shared/copies";
import type { PlaybackServer } from "../shared/playback/ports";
import { awaitCopy } from "../shared/prepare";
import type { CopyDto } from "../shared/types";
import { api } from "./data";

const routes = (id: number) => copyRoutes(id < 0 ? { id, homeId: -id } : { id });

export const webPlaybackServer: PlaybackServer = {
  keyframes: (copyId) => api.keyframes(routes(copyId).keyframes),
  saveResume: (w, leaving) => {
    const url = `/api/videos/${w.videoId}/resume`;
    const body = JSON.stringify({ resumeS: w.resumeS, copyId: w.copyId });
    try {
      if (leaving && navigator.sendBeacon) navigator.sendBeacon(url, new Blob([body], { type: "application/json" }));
      else void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
    } catch {}
  },
  // after a media error (WEB_RETRY, probe "file"): the file's first byte; a 503 is a Fallback not made or a drive hiccup
  fileStatus: async (copyId) => {
    const res = await fetch(routes(copyId).file, { headers: { range: "bytes=0-0" } }).catch(() => null);
    void res?.body?.cancel();
    return res ? res.status : null;
  },
  copyInfo: (copyId) => fetch(routes(copyId).info).then((x) => x.json() as Promise<CopyDto>).catch(() => null),
  // a Fallback being made (spec 3.4): the overlay shows while `awaitCopy` polls
  prepare: (copyId, w) =>
    awaitCopy(copyId < 0 ? { id: copyId, homeId: -copyId } : copyId, {
      fetch: (url, init) => fetch(url, init),
      sleep: w.sleep,
      cancelled: w.cancelled,
      onProgress: w.onProgress,
    }),
};
