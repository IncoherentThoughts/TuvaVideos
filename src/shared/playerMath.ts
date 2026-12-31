// Pure arithmetic of the Player: frame stepping from r_frame_rate, speed, volume, clamped seeks, A-B loop, time formats.

/** Used when a Copy has no r_frame_rate. */
export const FALLBACK_FPS = 30;

/** "30000/1001" -> 29.97; null when absent, zero or malformed. */
export function parseFrameRate(r: string | null | undefined): number | null {
  if (!r) return null;
  const [n, d] = r.split("/").map(Number);
  if (!n || !Number.isFinite(n)) return null;
  const v = d ? n / d : n;
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Frame number shown for time `t` (frame 0 starts at 0). */
export function frameNumber(t: number, fps: number): number {
  return Math.round(Math.max(0, t) * fps);
}

/** Half a millisecond past the frame boundary so the decoder presents frame n, not n-1, for a float time n/fps. */
const FRAME_EPS = 5e-4;

/** Target time of a frame step: the presentation time of the neighbouring frame, clamped to [0, last frame]. */
export function frameStepTarget(t: number, fps: number, dir: 1 | -1, durationS?: number | null): number {
  const n = Math.max(0, frameNumber(t, fps) + dir);
  let target = n / fps + FRAME_EPS;
  if (durationS != null && Number.isFinite(durationS) && durationS > 0) {
    const last = Math.max(0, Math.ceil(durationS * fps) - 1) / fps;
    target = Math.min(target, last + FRAME_EPS);
  }
  return target;
}

export const SPEED_MIN = 0.1;
export const SPEED_MAX = 8;

/** Additive speed, rounded to one decimal so 1.0 +0.1 -0.1 returns to exactly 1.0. */
export function speedBy(rate: number, delta: number): number {
  const r = Math.round((rate + delta) * 10) / 10;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, r));
}

/** Volume in 0..1, stepped in whole percent points. */
export function volumeBy(volume: number, deltaPercent: number): number {
  const pct = Math.round(volume * 100) + deltaPercent;
  return Math.min(100, Math.max(0, pct)) / 100;
}

export function clampTime(t: number, durationS: number | null | undefined): number {
  const max = durationS != null && Number.isFinite(durationS) && durationS > 0 ? durationS : Infinity;
  return Math.min(max, Math.max(0, t));
}

// ---- A-B loop (l: set A, set B, off) ----

export interface AbLoop {
  a: number | null;
  b: number | null;
}
export const AB_OFF: AbLoop = { a: null, b: null };

export function abToggle(ab: AbLoop, t: number): { ab: AbLoop; label: string } {
  if (ab.a == null) return { ab: { a: t, b: null }, label: "A-B loop: A set" };
  if (ab.b == null) {
    const [a, b] = t < ab.a ? [t, ab.a] : [ab.a, t];
    if (b - a < 0.05) return { ab, label: "A-B loop: B must be later than A" };
    return { ab: { a, b }, label: "A-B loop: B set" };
  }
  return { ab: AB_OFF, label: "A-B loop: off" };
}

/** A complete loop with both ends in order, else null (a half-set A is nothing worth keeping). */
export type StoredLoop = { a: number; b: number };
export function storedLoop(ab: AbLoop | StoredLoop | null | undefined): StoredLoop | null {
  if (!ab || ab.a == null || ab.b == null) return null;
  if (!Number.isFinite(ab.a) || !Number.isFinite(ab.b) || ab.a < 0 || ab.b - ab.a < 0.05) return null;
  return { a: ab.a, b: ab.b };
}

/**
 * Whether the playhead at t is inside a complete loop [A, B]. The loop is armed while the playhead is inside it, and a
 * user seek re-judges it: a seek out of the loop (before A or past B) leaves playback free there, and the loop applies
 * again once playback is back inside it.
 */
export function abInside(ab: AbLoop, t: number): boolean {
  return ab.a != null && ab.b != null && t >= ab.a - 0.001 && t <= ab.b;
}

/**
 * The time to jump back to when playback has run past B from inside the loop (`armed`), or ended with only A set,
 * else null. Past B but not armed (the user seeked there), playback carries on.
 */
export function abLoopTarget(ab: AbLoop, t: number, ended = false, armed = true): number | null {
  if (ab.a == null) return null;
  if (ab.b != null) return t >= ab.b && armed ? ab.a : null;
  return ended ? ab.a : null;
}

// ---- Chapter steps (`@`/PgDn next, `!`/PgUp previous) ----

/**
 * Which Chapter a Chapter step goes to: the index into `starts` (sorted), or -1 for the start of the Video. Back more
 * than 2 s into a Chapter restarts it first. Before the first Chapter, back goes to the start of the Video, never
 * forward to the first Chapter (WEB-9); next from the last Chapter restarts it, as before.
 */
export function chapterStepTarget(starts: readonly number[], t: number, dir: 1 | -1): number {
  let i = -1;
  starts.forEach((s, k) => {
    if (t >= s - 0.001) i = k;
  });
  if (dir < 0 && i < 0) return -1;
  if (dir < 0 && t - starts[i]! >= 2) i += 1; // restart the current one first
  return Math.min(starts.length - 1, Math.max(0, i + dir));
}

// ---- formats ----

export function fmtClock(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return "–:––";
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

// ---- keyframe seeks (spec 4.1) ----

/**
 * How far past the keyframe a keyframe seek lands. Chromium starts demuxing about 100 ms before the requested time
 * (measured 2026-10-13: a request up to 80 ms past a keyframe decoded the whole previous GOP, from 100 ms on only the
 * frames up to the target), so landing on the keyframe itself would cost the very GOP the snap is meant to skip.
 * 150 ms in is a handful of frames at any frame rate and not visible as a mislanding.
 */
export const KEYFRAME_LEAD = 0.15;
const EPS = 5e-4;

/** Index of the last keyframe at or before `t` in a sorted list, or -1. */
export function keyframeBefore(keyframes: readonly number[], t: number): number {
  let lo = 0, hi = keyframes.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (keyframes[mid]! <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * Where a keyframe seek lands (what mpv's plain arrows and seek bar do): KEYFRAME_LEAD past the keyframe nearest
 * `target`, so the browser decodes a few frames instead of a whole GOP. A relative seek (`from` given) never stays
 * put: when the nearest keyframe is the one already playing, the next one in the direction of travel is taken, so
 * short steps over long GOPs still move. Without an index the exact target comes back unchanged.
 */
export function keyframeSeekTarget(target: number, keyframes: readonly number[], from?: number): number {
  if (!keyframes.length) return target;
  const i = keyframeBefore(keyframes, target);
  const before = i >= 0 ? keyframes[i]! : null;
  const after = i + 1 < keyframes.length ? keyframes[i + 1]! : null;
  let k = before == null ? after! : after == null ? before : target - before <= after - target ? before : after;
  if (from != null) {
    const dir = Math.sign(target - from);
    const cur = keyframeBefore(keyframes, from + EPS); // the keyframe the current frame belongs to
    const onCur = cur >= 0 && from - keyframes[cur]! <= KEYFRAME_LEAD + 0.05; // sitting where a keyframe seek lands
    if (dir > 0 && k <= from + EPS) {
      if (cur + 1 >= keyframes.length) return target; // no keyframe ahead: the exact target (the end is near)
      k = keyframes[cur + 1]!;
    } else if (dir < 0 && cur >= 0 && k >= keyframes[cur]!) {
      const n = onCur ? cur - 1 : cur;
      if (n < 0) return 0;
      k = keyframes[n]!;
    }
  }
  return k + KEYFRAME_LEAD;
}

/** Where a seek asked for `target` really lands: inside the Video, and on a keyframe when an index is given. */
export function seekLanding(target: number, durationS: number | null, keyframes: readonly number[] | null, from?: number): number {
  const t = clampTime(target, durationS);
  return keyframes ? clampTime(keyframeSeekTarget(t, keyframes, from), durationS) : t;
}

/**
 * The Chapter loop's span (`L`): the Chapter keyed `key` from its start to the next Chapter's start, or to the Video's
 * end (Infinity while it is unknown: the `ended` event closes the loop then). Null when that Chapter is gone.
 */
export function chapterLoopSpan<C extends { startS: number }>(chapters: C[], key: (c: C) => string, want: string, duration: number | null): { a: number; b: number; chapter: C } | null {
  const sorted = [...chapters].sort((x, y) => x.startS - y.startS);
  const i = sorted.findIndex((c) => key(c) === want);
  if (i < 0) return null;
  const next = sorted.slice(i + 1).find((c) => c.startS > sorted[i]!.startS);
  return { a: sorted[i]!.startS, b: next?.startS ?? duration ?? Infinity, chapter: sorted[i]! };
}

/** The Chapter the playhead is in (the last one starting at or before `t`), or null before the first. */
export function chapterAtTime<C extends { startS: number }>(chapters: C[], t: number): C | null {
  let best: C | null = null;
  for (const c of chapters) if (c.startS <= t + 0.001 && (!best || c.startS >= best.startS)) best = c;
  return best;
}
