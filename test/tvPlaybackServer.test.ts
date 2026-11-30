// The TV's PlaybackServer answers a Live stream asked for like the desktop's (#282): made, busy with who holds the
// streams, or refused with the server's reason; and the TV names the server in "… is busy streaming to …" when it knows it.
import { afterEach, describe, expect, test } from "bun:test"
import { serverName, rememberServerName, forgetServerName } from "../src/tv/serverName"
import { tvPlaybackServer } from "../src/tv/playbackServer"

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  forgetServerName()
  delete (globalThis as { window?: unknown }).window
})
const answer = (status: number, body?: unknown) => {
  globalThis.fetch = (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as unknown as typeof fetch
}

describe("tvPlaybackServer.live", () => {
  test("a playlist that is made is ok", async () => {
    answer(200, "#EXTM3U")
    expect(await tvPlaybackServer.live!(1, "720")).toEqual({ status: "ok" })
  })
  test("503 busy names who holds the streams", async () => {
    answer(503, { error: "busy", streams: [{ device: "Living Room TV", title: "Song" }] })
    expect(await tvPlaybackServer.live!(1, "720")).toEqual({ status: "busy", holders: [{ device: "Living Room TV", title: "Song" }] })
  })
  test("any other refusal carries the server's reason", async () => {
    answer(500, { error: "ffmpeg missing" })
    expect(await tvPlaybackServer.live!(1, "720")).toEqual({ status: "refused", reason: "ffmpeg missing" })
  })
  test("no answer is refused with 'no answer'", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch")
    }) as unknown as typeof fetch
    expect(await tvPlaybackServer.live!(1, "720")).toEqual({ status: "refused", reason: "no answer" })
  })
})

describe("the TV's server name", () => {
  test("the shell's server first, then what the health answer said, else 'The server'", async () => {
    expect(serverName()).toBe("The server")
    globalThis.fetch = (async () => new Response(JSON.stringify({ name: "Basement Mac", drive: "mounted" }), { status: 200 })) as unknown as typeof fetch
    await rememberServerName()
    expect(serverName()).toBe("Basement Mac")
    ;(globalThis as { window?: unknown }).window = { tuvaTv: { base: "", exit() {}, restart() {}, server: { address: "a", name: "Study Mac", home: false } } }
    expect(serverName()).toBe("Study Mac")
  })
  test("a health answer without a name, or none at all, leaves 'The server'", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ drive: "mounted" }), { status: 200 })) as unknown as typeof fetch
    await rememberServerName()
    expect(serverName()).toBe("The server")
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch")
    }) as unknown as typeof fetch
    await rememberServerName()
    expect(serverName()).toBe("The server")
  })
})
