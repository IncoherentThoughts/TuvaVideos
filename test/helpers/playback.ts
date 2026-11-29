// Fakes for the Playback session's ports (src/shared/playback/ports.ts): a video element that emits events on command,
// an in-memory server, and a manual clock. No DOM library.

import type { Clock, PlaybackServer, ResumeWrite, VideoPort } from "../../src/shared/playback/ports";
import type { KeyframeStatusDto } from "../../src/shared/types";

type Listener = (e: Event) => void;

export class FakeVideo implements VideoPort {
  src = "";
  currentTime = 0;
  paused = true;
  error: { code: number } | null = null;
  readyState = 0;
  duration = NaN;
  /** Set to make the next `play()` calls reject (autoplay refused). */
  refusePlay = false;
  /** Every call made on the element, in order: "load <src at the time>", "play", "pause". */
  readonly calls: string[] = [];
  private readonly on = new Map<string, Set<Listener>>();

  play(): Promise<void> {
    this.calls.push("play");
    if (this.refusePlay) return Promise.reject(new Error("NotAllowedError"));
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.calls.push("pause");
    this.paused = true;
  }
  load() {
    this.calls.push(`load ${this.src}`);
    this.readyState = 0;
    this.error = null;
  }
  addEventListener(type: string, l: Listener) {
    let s = this.on.get(type);
    if (!s) this.on.set(type, (s = new Set()));
    s.add(l);
  }
  removeEventListener(type: string, l: Listener) {
    this.on.get(type)?.delete(l);
  }
  listenerCount(type: string): number {
    return this.on.get(type)?.size ?? 0;
  }

  // ---- events on command ----
  emit(type: string) {
    for (const l of [...(this.on.get(type) ?? [])]) l({ type } as Event);
  }
  /** The source's metadata arrived: duration known, readyState 1. */
  metadata(duration = 600) {
    this.duration = duration;
    this.readyState = 1;
    this.emit("loadedmetadata");
  }
  playing() {
    this.paused = false;
    this.emit("playing");
  }
  /** A media error with `MediaError.code` (1 aborted, 2 network, 3 decode, 4 source not supported). */
  fail(code: number) {
    this.error = { code };
    this.emit("error");
  }
  ended() {
    this.paused = true;
    this.emit("ended");
  }
}

/** Answers per Copy, given in order; the last one repeats. `"throw"` makes that call reject (the server is gone). */
export class MemoryServer implements PlaybackServer {
  readonly asked: number[] = [];
  /** Every Resume write, in order; `leaving` is what the page-leave beacon / keepalive would carry. */
  readonly resumes: (ResumeWrite & { leaving: boolean })[] = [];
  private readonly answers = new Map<number, (KeyframeStatusDto | "throw")[]>();
  /** Calls held until `release()`, when set: a slow server. */
  hold = false;
  private held: (() => void)[] = [];

  setKeyframes(copyId: number, ...answers: (KeyframeStatusDto | "throw")[]) {
    this.answers.set(copyId, answers);
  }
  release() {
    const h = this.held;
    this.held = [];
    for (const f of h) f();
  }
  saveResume(w: ResumeWrite, leaving: boolean) {
    this.resumes.push({ ...w, leaving });
  }
  keyframes(copyId: number): Promise<KeyframeStatusDto> {
    this.asked.push(copyId);
    const list = this.answers.get(copyId) ?? [{ state: "none" }];
    const a = list.length > 1 ? list.shift()! : list[0]!;
    const answer = () => (a === "throw" ? Promise.reject(new Error("unreachable")) : Promise.resolve(a));
    if (!this.hold) return answer();
    return new Promise((res, rej) => this.held.push(() => void answer().then(res, rej)));
  }
}

/** Time moves only when told. `advance(ms)` wakes every sleeper due by then, in order, and lets their work run. */
export class ManualClock implements Clock {
  private t = 0;
  private sleepers: { at: number; wake: () => void }[] = [];

  now() {
    return this.t;
  }
  sleep(ms: number): Promise<void> {
    return new Promise((wake) => this.sleepers.push({ at: this.t + ms, wake }));
  }
  get waiting(): number {
    return this.sleepers.length;
  }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      await flush();
      this.sleepers.sort((a, b) => a.at - b.at);
      const next = this.sleepers[0];
      if (!next || next.at > end) break;
      this.sleepers.shift();
      this.t = next.at;
      next.wake();
    }
    this.t = end;
    await flush();
  }
}

/** Let pending promise callbacks run. */
export const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
