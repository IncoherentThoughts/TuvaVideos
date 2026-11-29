// The TV's LiveElement (src/shared/playback/ports.ts): the webOS element plays a Live stream through its own HLS, so
// starting one is setting the playlist as `src`. Nothing to let go of.

import type { LiveElement } from "../shared/playback/ports"
import { liveUrl } from "./copies"
import { url } from "./data"

export const tvLiveElement: LiveElement = {
  start: (el, copyId, q) => {
    el.src = url(liveUrl(copyId, q))
    el.load()
    return true
  },
  stop: () => {},
}
