// The TV's PlaybackServer (src/shared/playback/ports.ts): the session's server calls on the TV's own client, which
// carries the shell's base URL and headers.

import { copyRoutes } from "../shared/copies"
import type { PlaybackServer } from "../shared/playback/ports"
import { liveUrl } from "./copies"
import { api, url, writes } from "./data"

export const tvPlaybackServer: PlaybackServer = {
  keyframes: (copyId) => api.keyframes(copyId),
  // every TV write is already a keepalive fetch, so leaving needs nothing more
  saveResume: (w) => writes.resume(w.videoId, w.resumeS, w.copyId),
  // after a media error (the one retry policy): did the server answer, is the Copy still Available…
  video: (videoId) => api.video(videoId).catch(() => null),
  // …and is the file still served (a deleted file 404s before the library notices, #281): a HEAD, a simple request
  // from the packaged shell's origin (a Range header would need a preflight); null when nothing answers
  fileStatus: (copyId) =>
    fetch(url(copyRoutes({ id: copyId }).file), { method: "HEAD" })
      .then((r) => r.status)
      .catch(() => null),
  // a Live stream's playlist asked for first, so a busy server is said, not a broken Copy: only busy is told apart
  live: async (copyId, q) => {
    const holders = await api.liveBusy(liveUrl(copyId, q))
    return holders ? { status: "busy", holders } : { status: "ok" }
  },
}
