// The web Player's CopyRules (src/shared/playback/ports.ts): this Mac's usable Copies, then the Home Server's
// (home-server-spec §5.3), and the web's wording of a Copy switch.

import { bestCopy, nextCopy } from "../shared/copies";
import type { CopyRules } from "../shared/playback/ports";
import type { CopyDto, VideoDto } from "../shared/types";
import { preferredCopies } from "../server/ranking";
import { copyLabel } from "./CopyPicker";

/** The Copies this play may use, best first: this Mac's usable ones, then the Home Server's. */
export const playable = (v: Pick<VideoDto, "copies" | "homeCopies">): CopyDto[] => preferredCopies(v.copies, v.homeCopies ?? []);

export const webCopyRules: CopyRules = {
  copies: playable,
  best: (v, skip) => bestCopy(playable(v), skip),
  next: (v, lostId, failed) => nextCopy(playable(v), lostId, failed),
  switching: (n) => ({ text: `Switching to ${n.homeId != null ? "Home Server" : n.rootKind} Copy · ${copyLabel(n)}`, ms: 2200 }),
  picked: (c) => ({ text: `Copy: ${copyLabel(c ?? { container: null, height: null })}` }),
  back: (b) => ({ text: `Copy available again · ${copyLabel(b)}`, ms: 2200 }),
};
