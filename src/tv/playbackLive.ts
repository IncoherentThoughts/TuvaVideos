// The TV's LiveElement (src/shared/playback/ports.ts). Samsung and LG play a Live stream through the element's own HLS,
// so starting one is setting the playlist as `src`. The Google TV app's WebView (`window.TuvaAndroid`) may claim native
// HLS too, but is not relied on: there it is hls.js, as in the browser app (src/web/hlsPlay.ts). hls.js asks with plain
// GETs (no added headers, no credentials), which the shell's `null` Origin needs, and runs without a worker.

import type { LiveElement, VideoPort } from "../shared/playback/ports"
import { attachLive, type LiveSource } from "../web/hlsPlay"
import { liveUrl } from "./copies"
import { url } from "./data"
import { MEDIA_ERR_NETWORK } from "../shared/playback/retry"

const MEDIA_ERR_DECODE = 3

const android = (): boolean => typeof window !== "undefined" && "TuvaAndroid" in window

/**
 * hls.js giving up reaches the session the way a native stream's failure does: the element's `error` event, with an
 * `error.code`. Not `onFatal`: that only falls back to Original, so a Copy that plays only as a Live stream would stall.
 */
function fail(el: VideoPort & EventTarget, code: number) {
  Object.defineProperty(el, "error", { configurable: true, value: { code } })
  el.dispatchEvent(new Event("error"))
}

/** At most one hls.js instance: every start and stop lets go of the one before. */
export function createTvLiveElement(attach: typeof attachLive = attachLive): LiveElement {
  let live: { source: LiveSource; el: VideoPort } | null = null
  const stop = () => {
    if (!live) return
    const { source, el } = live
    live = null
    Reflect.deleteProperty(el, "error") // `fail`'s own property: the element's real `error` shows again
    source.detach()
  }
  return {
    start: (el, copyId, q, at) => {
      stop()
      const playlist = url(liveUrl(copyId, q))
      if (!android()) {
        el.src = playlist
        el.load()
        return true
      }
      const video = el as HTMLVideoElement
      const source = attach(
        video,
        playlist,
        at,
        (_status, network) => {
          // an element with an error of its own has already told the session
          if (!video.error) fail(video, network ? MEDIA_ERR_NETWORK : MEDIA_ERR_DECODE)
        },
        true,
      )
      if (!source) return false
      live = { source, el }
      return true
    },
    stop,
  }
}

export const tvLiveElement: LiveElement = createTvLiveElement()
