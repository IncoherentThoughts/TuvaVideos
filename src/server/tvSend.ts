// Send to TV, the Library Server's side (docs/tv-spec.md 12): which TVs hold the long poll `GET /api/tv/next`, and the
// one "play this now" waiting for each. All in memory, nothing is persisted.

export interface TvPlay {
  videoId: string;
  /** Null: the TV starts at the Resume position. */
  startS: number | null;
}

export interface TvSendTimes {
  /** How long a poll is held with nothing to say. */
  holdMs: number;
  /** A TV stays connected this long after its last poll ended (it is asking again). */
  graceMs: number;
  /** A send no poll has taken is dropped after this. */
  ttlMs: number;
}

export const TV_SEND_TIMES: TvSendTimes = { holdMs: 25_000, graceMs: 5_000, ttlMs: 10_000 };

interface Tv {
  /** Answers the held poll. */
  answer: ((play: TvPlay | null) => void) | null;
  /** When the last poll ended; 0 for none. */
  endedAt: number;
  pending: { play: TvPlay; timer: ReturnType<typeof setTimeout> } | null;
}

export class TvSends {
  private tvs = new Map<string, Tv>();
  readonly times: TvSendTimes;

  constructor(times: Partial<TvSendTimes> = {}) {
    this.times = { ...TV_SEND_TIMES, ...times };
  }

  private tv(ip: string): Tv {
    let t = this.tvs.get(ip);
    if (!t) this.tvs.set(ip, (t = { answer: null, endedAt: 0, pending: null }));
    return t;
  }

  /** One TV's poll. A poll it already has open is released: the newest gets the next send. */
  poll(ip: string, signal?: AbortSignal): Promise<TvPlay | null> {
    const t = this.tv(ip);
    t.answer?.(null);
    // one that already hung up takes nothing: what is waiting stays for the next
    const waiting = signal?.aborted ? null : this.take(t);
    if (waiting || signal?.aborted) {
      t.endedAt = Date.now();
      return Promise.resolve(waiting);
    }
    return new Promise((resolve) => {
      const done = (play: TvPlay | null) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", gone);
        if (t.answer === done) t.answer = null;
        t.endedAt = Date.now();
        resolve(play);
      };
      const gone = () => done(null);
      const timer = setTimeout(gone, this.times.holdMs);
      signal?.addEventListener("abort", gone);
      t.answer = done;
    });
  }

  connected(ip: string): boolean {
    const t = this.tvs.get(ip);
    return !!t && (!!t.answer || (t.endedAt > 0 && Date.now() - t.endedAt <= this.times.graceMs));
  }

  /** False when the TV is not connected. The newest send wins. */
  send(ip: string, play: TvPlay): boolean {
    if (!this.connected(ip)) return false;
    const t = this.tv(ip);
    this.take(t);
    if (t.answer) t.answer(play);
    else t.pending = { play, timer: setTimeout(() => (t.pending = null), this.times.ttlMs) };
    return true;
  }

  private take(t: Tv): TvPlay | null {
    const p = t.pending;
    if (!p) return null;
    clearTimeout(p.timer);
    t.pending = null;
    return p.play;
  }

  /** This TV is gone (removed, or the server is off): its poll is answered and its send dropped. */
  release(ip: string): void {
    const t = this.tvs.get(ip);
    if (!t) return;
    this.take(t);
    t.answer?.(null);
    this.tvs.delete(ip);
  }

  clear(): void {
    for (const ip of [...this.tvs.keys()]) this.release(ip);
  }
}

/** A send's body: a Video id and a start (null, or seconds from 0). */
export function parseTvPlay(body: unknown): TvPlay | null {
  const b = body as { videoId?: unknown; startS?: unknown } | null;
  if (!b || typeof b.videoId !== "string" || !b.videoId) return null;
  const s = b.startS;
  if (s !== null && !(typeof s === "number" && Number.isFinite(s) && s >= 0)) return null;
  return { videoId: b.videoId, startS: s as number | null };
}
