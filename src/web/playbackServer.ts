// The web Player's PlaybackServer (src/shared/playback/ports.ts): the session's server calls on the same-origin
// client. A negative Copy id is a Home Server Copy, routed to `/home/…` (home-server-spec 6).

import { copyRoutes } from "../shared/copies";
import type { PlaybackServer } from "../shared/playback/ports";
import { api } from "./data";

const routes = (id: number) => copyRoutes(id < 0 ? { id, homeId: -id } : { id });

export const webPlaybackServer: PlaybackServer = {
  keyframes: (copyId) => api.keyframes(routes(copyId).keyframes),
};
