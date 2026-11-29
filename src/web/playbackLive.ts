// The web Player's LiveElement (src/shared/playback/ports.ts): a Live stream in the desktop element through the
// browser's own HLS or hls.js (src/web/hlsPlay.ts). One per Player: it holds the running hls.js instance.

import { liveRoute } from "../shared/copies";
import type { LiveElement } from "../shared/playback/ports";
import { attachLive, type LiveSource } from "./hlsPlay";

export function webLiveElement(): LiveElement {
  let live: LiveSource | null = null;
  const stop = () => {
    live?.detach();
    live = null;
  };
  return {
    start: (el, copyId, q, at, onFatal) => {
      stop();
      live = attachLive(el as HTMLVideoElement, liveRoute(copyId < 0 ? { id: copyId, homeId: -copyId } : { id: copyId }, q), at, () => onFatal());
      return live != null;
    },
    stop,
  };
}
