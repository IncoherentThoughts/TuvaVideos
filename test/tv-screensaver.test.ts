import { afterEach, describe, expect, test } from "bun:test"
import { holdScreenSaver } from "../src/tv/screenSaver"

// The Google TV side of the screensaver hold; the Samsung one is in tv-player.test.ts.
const g = globalThis as unknown as { window?: unknown }
const had = "window" in g
const prev = g.window
afterEach(() => {
  if (had) g.window = prev
  else delete g.window
})

const samsung = (calls: unknown[]) => ({
  appcommon: { AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0, SCREEN_SAVER_ON: 1 }, setScreenSaver: (s: number) => calls.push(s) },
})

describe("screensaver hold (Google TV bridge)", () => {
  test("keepScreenOn follows the hold", () => {
    const calls: boolean[] = []
    g.window = { TuvaAndroid: { keepScreenOn: (on: boolean) => calls.push(on) } }
    holdScreenSaver(true)
    holdScreenSaver(false)
    expect(calls).toEqual([true, false])
  })

  test("a bridge that throws is not the Player's problem", () => {
    g.window = {
      TuvaAndroid: {
        keepScreenOn: () => {
          throw new Error("gone")
        },
      },
    }
    expect(() => holdScreenSaver(true)).not.toThrow()
  })

  test("no bridge: webapis as before, and nothing at all without either", () => {
    const calls: unknown[] = []
    g.window = { webapis: samsung(calls) }
    holdScreenSaver(true)
    holdScreenSaver(false)
    expect(calls).toEqual([0, 1])
    g.window = {}
    expect(() => holdScreenSaver(true)).not.toThrow()
  })
})
