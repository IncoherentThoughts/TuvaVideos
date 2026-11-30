// The retry policy (src/shared/playback/retry.ts, moved from src/tv/playRetry.ts in #268), pure: one policy for both
// Players since #281 — the outage backoff, the network retries, the one decode retry (audit TV-2), and the file's 503
// (web asks for the file). The session drives it in test/playbackFailover.test.ts.
import { describe, expect, test } from "bun:test";
import { DECODE_RETRY_MS, MEDIA_ERR_NETWORK, NET_TRIES_WITH_SERVER, RETRY, onPlayError, retryDelayMs, type PlayErrorFacts } from "../src/shared/playback/retry";

const DECODE = 3;
const SRC = 4;

describe("retry the network, fail only a real decode error", () => {
  const f = (o: Partial<PlayErrorFacts> = {}): PlayErrorFacts => ({ serverAnswered: true, code: 3, intact: true, decodeRetried: false, netTries: 0, outageTries: 0, hiccupTries: 0, ...o });

  test("the Library Server not answering retries with backoff for as long as it takes, whatever the element says", () => {
    for (const code of [SRC, MEDIA_ERR_NETWORK, DECODE, null]) {
      expect(onPlayError(f({ serverAnswered: false, code }), RETRY)).toEqual({ t: "retry", ms: 1500, kind: "outage" });
    }
    expect(onPlayError(f({ serverAnswered: false, outageTries: 50, decodeRetried: true, intact: false }))).toEqual({ t: "retry", ms: 15000, kind: "outage" });
    expect([1, 2, 3, 4, 5, 6, 9].map(retryDelayMs)).toEqual([1500, 3000, 5000, 8000, 12000, 15000, 15000]);
  });

  test("a network error with the server answering retries a few times, then is Copy unavailable, never the codecs message", () => {
    for (let n = 0; n < NET_TRIES_WITH_SERVER; n++) expect(onPlayError(f({ code: MEDIA_ERR_NETWORK, netTries: n }))).toMatchObject({ t: "retry", kind: "net" });
    expect(onPlayError(f({ code: MEDIA_ERR_NETWORK, netTries: NET_TRIES_WITH_SERVER }))).toEqual({ t: "lose", failed: false });
    // a long outage first (the Mac asleep): the stream error once the server is back still gets its retries
    expect(onPlayError(f({ code: MEDIA_ERR_NETWORK, outageTries: 20 }))).toMatchObject({ t: "retry", kind: "net" });
  });

  test("a decode error with the server answering: one retry, then failed", () => {
    expect(onPlayError(f({ code: DECODE }))).toEqual({ t: "retry", ms: DECODE_RETRY_MS, kind: "decode" });
    expect(onPlayError(f({ code: DECODE, decodeRetried: true }))).toEqual({ t: "lose", failed: true });
    expect(onPlayError(f({ code: SRC, decodeRetried: true }))).toEqual({ t: "lose", failed: true });
  });

  test("a Copy no longer Available is lost (fail over), not failed", () => {
    expect(onPlayError(f({ intact: false }))).toEqual({ t: "lose", failed: false });
    expect(onPlayError(f({ intact: false, code: MEDIA_ERR_NETWORK }))).toEqual({ t: "lose", failed: false });
  });
});

describe("the file asked for (web): a 503 is a Fallback not made or a drive hiccup; the rest as above", () => {
  const f = (o: Partial<PlayErrorFacts> = {}): PlayErrorFacts => ({ serverAnswered: true, code: MEDIA_ERR_NETWORK, intact: true, fileStatus: 503, fallbackReady: true, decodeRetried: false, netTries: 0, outageTries: 0, hiccupTries: 0, ...o });

  test("a 503 with the Fallback made: two more tries 1.5 s apart, then failed", () => {
    expect(onPlayError(f())).toEqual({ t: "retry", ms: 1500, kind: "hiccup" });
    expect(onPlayError(f({ hiccupTries: 1 }))).toEqual({ t: "retry", ms: 1500, kind: "hiccup" });
    expect(onPlayError(f({ hiccupTries: 2 }))).toEqual({ t: "lose", failed: true });
  });

  test("a 503 with the Fallback not made: prepare it, however many tries were made", () => {
    expect(onPlayError(f({ fallbackReady: false }))).toEqual({ t: "prepare" });
    expect(onPlayError(f({ fallbackReady: false, hiccupTries: 2 }))).toEqual({ t: "prepare" });
  });

  test("no answer: the outage backoff (#281: web used to fail the Copy at once)", () => {
    expect(onPlayError(f({ serverAnswered: false, fileStatus: undefined }))).toEqual({ t: "retry", ms: 1500, kind: "outage" });
  });

  test("the file served (2xx): the element's error decides, as on the TV; gone (404): unavailable", () => {
    expect(onPlayError(f({ fileStatus: 206 }))).toMatchObject({ t: "retry", kind: "net" });
    expect(onPlayError(f({ fileStatus: 200, code: DECODE }))).toMatchObject({ t: "retry", kind: "decode" });
    expect(onPlayError(f({ fileStatus: 404, intact: false }))).toEqual({ t: "lose", failed: false });
  });
});
