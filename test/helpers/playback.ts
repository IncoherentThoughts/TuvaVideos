// Fakes for the Playback session's ports (src/shared/playback/ports.ts): a video element that emits events on command,
// an in-memory server, and a manual clock. No DOM library.

import type { LiveQuality } from "../../src/shared/liveQuality";
import type { Clock, HomeReach, LiveAnswer, LiveElement, PlaybackServer, PrepareWait, ResumeWrite, VideoPort } from "../../src/shared/playback/ports";
import type { PrepareResult } from "../../src/shared/prepare";
import type { CopyDto, KeyframeStatusDto, VideoDto } from "../../src/shared/types";

type Listener = (e: Event) => void;

export class FakeVideo implements VideoPort {
  src = "";
  currentTime = 0;
  private isPaused = true;
  error: { code: number } | null = null;
  readyState = 0;
  duration = NaN;
  /** Set to make the next `play()` calls reject (autoplay refused). */
  refusePlay = false;
  /** Every call made on the element, in order: "load <src at the time>", "play", "pause". */
  readonly calls: string[] = [];
  private readonly on = new Map<string, Set<Listener>>();

  /** As a real element: a change fires "play" or "pause" (setting it stands for the user's play/pause). */
  get paused(): boolean {
    return this.isPaused;
  }
  set paused(p: boolean) {
    if (p === this.isPaused) return;
    this.isPaused = p;
    this.emit(p ? "pause" : "play");
  }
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
  getAttribute(_name: "src"): string | null {
    return this.src || null;
  }
  removeAttribute(_name: "src") {
    this.calls.push("empty");
    this.src = "";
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
  /** A fatal error as Chrome gives it: the element is marked paused first, with no "pause" event, then "error" (#281). */
  crash(code: number) {
    this.isPaused = true;
    this.fail(code);
  }
  /** A fatal error as the Browser pane's Chromium was seen to give it (#281 smoke): "error", then "pause" with the error set. */
  failThenPause(code: number) {
    this.fail(code);
    this.paused = true;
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
  /** TV probe: the Video `video()` answers with; `down`: the server does not answer (the file probe gets null too). Every ask is recorded. */
  videoAnswer: VideoDto | null = null;
  down = false;
  readonly videoAsks: string[] = [];
  /** Web probe: the file's status per Copy, in order, the last repeating (default 200); null: nothing answers. */
  private readonly statuses = new Map<number, (number | null)[]>();
  readonly fileAsks: number[] = [];
  /** Web: `GET /api/copies/:id` per Copy (default null). */
  readonly infos = new Map<number, CopyDto | null>();
  /** Web: how each Fallback wait ends, in order, the last repeating (default "ready"); it reports 0.5 and sleeps 700 ms first. */
  prepareResults: PrepareResult[] = ["ready"];
  readonly prepareAsks: number[] = [];
  /** Live streams: the answers per Copy, in order, the last repeating (default ok); every ask is recorded as "id@q". */
  private readonly liveAnswers = new Map<number, LiveAnswer[]>();
  readonly liveAsks: string[] = [];
  /** Web: what the Home Server answers a health check (`"throw"`: this machine's own server does not answer); every ask is counted. */
  homeReach: HomeReach | "throw" = { connected: true, server: "Mac mini" };
  homeAsks = 0;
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
  setLive(copyId: number, ...a: LiveAnswer[]) {
    this.liveAnswers.set(copyId, a);
  }
  live(copyId: number, q: LiveQuality): Promise<LiveAnswer> {
    this.liveAsks.push(`${copyId}@${q}`);
    const list = this.liveAnswers.get(copyId) ?? [{ status: "ok" }];
    const a = list.length > 1 ? list.shift()! : list[0]!;
    return this.slow(() => Promise.resolve(a));
  }
  fileUrl(copyId: number): string {
    return `/f/${copyId}`;
  }
  home(): Promise<HomeReach> {
    this.homeAsks++;
    return this.slow(() => (this.homeReach === "throw" ? Promise.reject(new Error("unreachable")) : Promise.resolve(this.homeReach as HomeReach)));
  }
  setFileStatus(copyId: number, ...s: (number | null)[]) {
    this.statuses.set(copyId, s);
  }
  /** TV only: the web adapter has no Video refresh (`MemoryServer.web()`), so neither does a web session's fake. */
  video?: (videoId: string) => Promise<VideoDto | null> = (videoId) => {
    this.videoAsks.push(videoId);
    return this.slow(() => (this.down ? Promise.reject(new Error("unreachable")) : Promise.resolve(this.videoAnswer)));
  };
  /** The server as the web adapter offers it: no `video()`. */
  static web(): MemoryServer {
    const s = new MemoryServer();
    s.video = undefined;
    return s;
  }
  fileStatus(copyId: number): Promise<number | null> {
    this.fileAsks.push(copyId);
    const list = this.statuses.get(copyId) ?? [200];
    const a = list.length > 1 ? list.shift()! : list[0]!;
    return this.slow(() => Promise.resolve(this.down ? null : a));
  }
  copyInfo(copyId: number): Promise<CopyDto | null> {
    return Promise.resolve(this.infos.get(copyId) ?? null);
  }
  async prepare(copyId: number, w: PrepareWait): Promise<PrepareResult> {
    this.prepareAsks.push(copyId);
    const list = this.prepareResults;
    const res = list.length > 1 ? list.shift()! : list[0]!;
    w.onProgress(0.5);
    await w.sleep(700);
    return w.cancelled() ? "cancelled" : res;
  }
  private slow<T>(answer: () => Promise<T>): Promise<T> {
    if (!this.hold) return answer();
    return new Promise((res, rej) => this.held.push(() => void answer().then(res, rej)));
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

/** The element side of a Live stream: records each start and stop; `src` becomes the stream as the TV's does. */
export class FakeLive implements LiveElement {
  /** Every call, in order: "start id@q from at" or "stop". */
  readonly calls: string[] = [];
  /** Set to false: this browser plays no Live stream. */
  plays = true;
  /** The `onFatal` of the stream last started (hls.js giving up). */
  fatal: (() => void) | null = null;
  start(el: VideoPort, copyId: number, q: LiveQuality, at: number, onFatal: () => void): boolean {
    this.calls.push(`start ${copyId}@${q} from ${at}`);
    if (!this.plays) return false;
    this.fatal = onFatal;
    el.src = `/live/${copyId}?q=${q}`;
    el.load();
    return true;
  }
  stop() {
    this.calls.push("stop");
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

/** A Copy as the server sends it: Available, local, plays as-is everywhere; `o` overrides. */
export function copyOf(id: number, o: Partial<CopyDto> = {}): CopyDto {
  return {
    id, rootKind: "local", size: 1000, container: "mp4", videoCodec: "h264", audioCodec: "aac", width: 1920, height: 1080, durationS: 600,
    rFrameRate: "30/1", frameRate: 30, available: true, missing: false, playback: "native", tv: { decision: null, order: "file" },
    fallback: { state: "none" }, url: `/api/copies/${id}/file`, path: `/r/${id}.mp4`, ...o,
  };
}

/** A Video with these Copies (only what playback reads is filled in). */
export function videoOf(copies: CopyDto[], o: Partial<VideoDto> = {}): VideoDto {
  return { id: "v1", copies, homeCopies: [], resumeS: null, durationS: 600, ...o } as unknown as VideoDto;
}

/** Let pending promise callbacks run. */
export const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
