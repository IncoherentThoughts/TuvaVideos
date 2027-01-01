// Send to TV in the browser (tv-spec 12.5), the pure part: which TVs can play a Video, and the page's one poll of the
// connected TVs.
import type { SendTvDto, VideoDto } from "../shared/types";

export const TV_POLL_MS = 5_000;

/**
 * The TVs that can play this Video. One on this Mac's Library Server needs a Copy that plays here (`available`: this
 * Mac's own Copies only, never a Home Server one); one on the Home Server's needs a usable Copy there (`homeCopies`,
 * filled whether or not this Mac has a Copy too). The server's 409 is the backstop.
 */
export function tvsFor(v: Pick<VideoDto, "available" | "homeCopies">, tvs: readonly SendTvDto[]): SendTvDto[] {
  return tvs.filter((t) => (t.server === "here" ? v.available : !!v.homeCopies?.length));
}

/** The button's accessible name. */
export const sendLabel = (tvs: readonly SendTvDto[]) => (tvs.length === 1 ? `Play on ${tvs[0]!.name}` : "Play on a TV");

const sameTvs = (a: readonly SendTvDto[], b: readonly SendTvDto[]) =>
  a.length === b.length && a.every((t, i) => t.id === b[i]!.id && t.name === b[i]!.name && t.server === b[i]!.server && t.serverName === b[i]!.serverName);

export interface TvPollEnv {
  list(): Promise<SendTvDto[]>;
  visible(): boolean;
  /** Calls `f` when the tab is shown or hidden; returns the way to stop. */
  watch(f: () => void): () => void;
  later(f: () => void, ms: number): () => void;
}

/**
 * One poll for the page: it runs while someone is subscribed and the tab is visible, re-reads when the tab becomes
 * visible, and tells the subscribers only when the list changed (a grid has many cards).
 */
export function createTvPoll(env: TvPollEnv) {
  const subs = new Set<() => void>();
  let tvs: SendTvDto[] = [];
  let cancel: (() => void) | null = null;
  let unwatch: (() => void) | null = null;
  let reading = false;

  const stop = () => {
    cancel?.();
    cancel = null;
  };
  const set = (next: SendTvDto[]) => {
    if (sameTvs(tvs, next)) return;
    tvs = next;
    for (const f of subs) f();
  };
  const read = async () => {
    stop();
    if (reading || !subs.size || !env.visible()) return;
    reading = true;
    // no answer: this Mac's app is not there, so no TV can be sent to
    set(await env.list().catch(() => []));
    reading = false;
    if (subs.size && env.visible()) cancel = env.later(() => void read(), TV_POLL_MS);
  };

  return {
    current: () => tvs,
    /** Read again now (a send found its TV gone). */
    refresh: () => read(),
    subscribe(f: () => void): () => void {
      subs.add(f);
      if (subs.size === 1) {
        unwatch = env.watch(() => void (env.visible() ? read() : stop()));
        void read();
      }
      return () => {
        subs.delete(f);
        if (subs.size) return;
        stop();
        unwatch?.();
        unwatch = null;
      };
    },
  };
}
