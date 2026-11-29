// The TV's CopyRules (src/shared/playback/ports.ts): a Copy the TV plays as-is first, then one it plays as a Live
// stream (`pickPlayable`), and the TV's wording of a Copy switch.

import type { CopyRules } from "../shared/playback/ports"
import { pickPlayable, tvPlays } from "./copies"
import { copyLabel } from "./copyList"

export const tvCopyRules: CopyRules = {
  copies: (v) => v.copies,
  best: (v, skip) => pickPlayable(v.copies, skip)?.copy ?? null,
  next: (v, lostId, failed) => pickPlayable(v.copies, new Set([...failed, lostId]))?.copy ?? null,
  switching: (n) => ({ text: `Switching to ${n.rootKind} Copy · ${copyLabel(n)}`, ms: 3000 }),
  picked: (c) => ({ text: c ? `Copy: ${copyLabel(c)} · ${c.rootKind}` : "Copy" }),
  needsLive: (c) => !tvPlays(c),
  back: (b) => ({ text: `Copy available again · ${copyLabel(b)}`, ms: 2600 }),
}
