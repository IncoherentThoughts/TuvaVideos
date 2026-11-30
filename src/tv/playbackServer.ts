// The TV's PlaybackServer (src/shared/playback/ports.ts): the session's server calls on the TV's own client, which
// carries the shell's base URL and headers.

import type { PlaybackServer } from "../shared/playback/ports"
import { liveUrl } from "./copies"
import { api, writes } from "./data"

export const tvPlaybackServer: PlaybackServer = {
  keyframes: (copyId) => api.keyframes(copyId),
  // every TV write is already a keepalive fetch, so leaving needs nothing more
  saveResume: (w) => writes.resume(w.videoId, w.resumeS, w.copyId),
  // after a media error (the one retry policy, no prepareFallbacks: the Video is asked): did the server answer, is the Copy still intact
  video: (videoId) => api.video(videoId).catch(() => null),
  // a Live stream's playlist asked for first, so a busy server is said, not a broken Copy: only busy is told apart
  live: async (copyId, q) => {
    const holders = await api.liveBusy(liveUrl(copyId, q))
    return holders ? { status: "busy", holders } : { status: "ok" }
  },
}
