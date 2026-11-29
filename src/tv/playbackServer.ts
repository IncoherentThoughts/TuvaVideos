// The TV's PlaybackServer (src/shared/playback/ports.ts): the session's server calls on the TV's own client, which
// carries the shell's base URL and headers.

import type { PlaybackServer } from "../shared/playback/ports"
import { api } from "./data"

export const tvPlaybackServer: PlaybackServer = {
  keyframes: (copyId) => api.keyframes(copyId),
}
