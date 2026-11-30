// How the TV words the server in "… is busy streaming to …" (#282): the shell's server when it names one, else the
// `name` of the TV Server's `/api/health` answer (asked once, by the Player), else "The server".

import { TV_SETTINGS, type PlaybackSettings } from "../shared/playback/ports"
import { api, shell } from "./data"

const FALLBACK = "The server"
let healthName: string | null = null

/** Ask the TV Server's health once for its name; no answer or no name leaves the fallback. */
export async function rememberServerName(): Promise<void> {
  const h = await api.health().catch(() => null)
  if (typeof h?.name === "string" && h.name) healthName = h.name
}

export const forgetServerName = () => {
  healthName = null
}

export const serverName = (): string => shell()?.server?.name || healthName || FALLBACK

/** The TV session's settings: the shared TV ones, naming the server as the TV knows it. */
export const tvSettings: PlaybackSettings = { ...TV_SETTINGS, live: { serverName } }
