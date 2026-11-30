// What the Playback session says about a Copy switch: one wording and timing on both Players (#281, the desktop's). The
// TV's Copy list keeps its own longer label with the codecs (src/tv/copyList.ts); these messages do not carry them.

import type { CopyDto } from "../types"

/** How long each Copy message stays up. */
export const COPY_MESSAGE_MS = 3000

/** A frame height as the desktop labels it: 4K from 2000 up, else `1080p`; nothing when unknown. */
export function resolutionLabel(height: number | null | undefined): string {
  if (!height) return ""
  if (height >= 2000) return "4K"
  return `${height}p`
}

/** A Copy as the messages and the desktop's Copy picker name it: `mp4 · 1080p` ("Copy" when neither is known). */
export const copyLabel = (c: Pick<CopyDto, "container" | "height">): string => [c.container, resolutionLabel(c.height)].filter(Boolean).join(" · ") || "Copy"

/** A transient message and how long it shows (no `ms`: the Player's default). */
export interface Said {
  text: string
  ms?: number
}

/** Failing over to `c`: "Switching to local Copy · mp4 · 1080p" (a Home Server Copy: "Home Server"). */
export const switchingMessage = (c: CopyDto): Said => ({ text: `Switching to ${c.homeId != null ? "Home Server" : c.rootKind} Copy · ${copyLabel(c)}`, ms: COPY_MESSAGE_MS })

/** The user picked `c` (undefined: not in the Video). */
export const pickedMessage = (c: CopyDto | undefined): Said => ({ text: `Copy: ${copyLabel(c ?? { container: null, height: null })}`, ms: COPY_MESSAGE_MS })

/** `c` plays again after "Copy unavailable". */
export const backMessage = (c: CopyDto): Said => ({ text: `Copy available again · ${copyLabel(c)}`, ms: COPY_MESSAGE_MS })
