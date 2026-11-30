// The TV's CopyRules (src/shared/playback/ports.ts): a Copy the TV plays as-is first, then one it plays as a Live
// stream (`pickPlayable`). What a switch says is shared with the desktop (src/shared/playback/copyMessages.ts, #281).

import type { CopyRules } from "../shared/playback/ports"
import { pickPlayable, tvPlays } from "./copies"

export const tvCopyRules: CopyRules = {
  copies: (v) => v.copies,
  best: (v, skip) => pickPlayable(v.copies, skip)?.copy ?? null,
  next: (v, lostId, failed) => pickPlayable(v.copies, new Set([...failed, lostId]))?.copy ?? null,
  needsLive: (c) => !tvPlays(c),
}
