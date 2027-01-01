// Send to TV, the TV's side (docs/tv-spec.md 12): the long poll that makes this TV "connected" and hands what was sent
// to the app. No DOM: the fetch and the clock are injected, so bun tests drive it.
import { ApiError, type TvPlay } from "./data"

/** The Player on screen, if any, for the Resume write before a sent Video takes its place. */
export const playerOnScreen: { writeResume: (() => void) | null } = { writeResume: null }

/** A held poll answers within 25 s: one silent this long is on a dead connection. */
const POLL_TIMEOUT_MS = 40_000
const RETRY_MS = 1_000
const RETRY_MAX_MS = 15_000
/** A server without the route (an older one). */
export const OLD_SERVER_MS = 5 * 60_000
/** An empty answer this soon was not held (another poll from this address released it): do not spin. */
const EMPTY_QUICK_MS = 2_000

export interface SendPollEnv {
  next: (signal: AbortSignal) => Promise<{ play: TvPlay | null }>
  play: (p: TvPlay) => void
  signal: AbortSignal
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(t)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const t = setTimeout(done, ms)
    signal.addEventListener("abort", done)
  })

/** Polls until `signal` aborts, which also drops the poll in flight. */
export async function pollSends(env: SendPollEnv): Promise<void> {
  const { signal } = env
  const sleep = env.sleep ?? wait
  const now = env.now ?? Date.now
  let failures = 0
  while (!signal.aborted) {
    const req = new AbortController() // Chromium 94 has no AbortSignal.any or .timeout
    const drop = () => req.abort()
    signal.addEventListener("abort", drop)
    const timer = setTimeout(drop, POLL_TIMEOUT_MS)
    const at = now()
    try {
      const { play } = await env.next(req.signal)
      failures = 0
      if (signal.aborted) break
      if (play) env.play(play)
      else if (now() - at < EMPTY_QUICK_MS) await sleep(EMPTY_QUICK_MS, signal)
    } catch (e) {
      if (signal.aborted) break
      const old = e instanceof ApiError && e.status === 404
      await sleep(old ? OLD_SERVER_MS : Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** failures++), signal)
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", drop)
    }
  }
}
