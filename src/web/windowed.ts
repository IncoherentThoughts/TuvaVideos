// Windowed rendering for the big grids: only the first `limit` items are in the DOM, and a sentinel under the grid
// grows the window as the user scrolls towards it. Every navigation back to the Library used to rebuild all ~1800
// cards (~25k DOM nodes) at once, which is what froze the page for seconds (more so with extensions such as Dark
// Reader that walk every node). The window size lives in the history entry's state: Back lands on a grid tall
// enough for the browser to restore the scroll position, while a fresh visit starts small.
import { useEffect, useRef, useState } from "preact/hooks";

export const WINDOW_STEP = 96; // about four screens of cards on a wide window
const stateKey = "window";

export interface WindowedOptions {
  /** The scrolling element the sentinel is observed in (a panel body); the window by default. */
  root?: { current: Element | null };
  /** Keep the size to this list alone: no history state, a fresh visit starts at `step`. */
  local?: boolean;
}

const remembered = (): number => {
  const n = (history.state as { [stateKey]?: unknown } | null)?.[stateKey];
  return typeof n === "number" && n > 0 ? n : WINDOW_STEP;
};

/** The window for the list `key`: the one held, or, when the list just changed, the one its history entry kept
 *  (Back), else a fresh start. Read during render, so the first frame of the changed list is already tall enough. */
export function windowSize(held: { key: string; n: number }, key: string, step: number, local: boolean | undefined, state: unknown): number {
  if (held.key === key) return held.n;
  if (local) return step;
  const n = (state as { [stateKey]?: unknown } | null)?.[stateKey];
  return typeof n === "number" && n > 0 ? n : step;
}

/** `key` identifies the list (the filter query). */
export function useWindowed(key: string, total: number, step = WINDOW_STEP, opts: WindowedOptions = {}): { limit: number; sentinel: { current: HTMLDivElement | null } } {
  const [held, setHeld] = useState(() => ({ key, n: opts.local ? step : remembered() }));
  const limit = windowSize(held, key, step, opts.local, held.key === key ? null : history.state);
  const sentinel = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (held.key !== key) setHeld({ key, n: limit });
  }, [key]);

  // Keep the history entry's state in step with the window, so Back comes back to the same size.
  useEffect(() => {
    if (opts.local) return;
    try {
      history.replaceState({ ...(history.state as object | null), [stateKey]: limit }, "");
    } catch {}
  }, [limit]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || limit >= total) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setHeld((h) => ({ ...h, n: Math.min(total, h.n + step) }));
      },
      { root: opts.root?.current ?? null, rootMargin: opts.local ? "200px 0px" : "1200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [limit, total, step]);

  return { limit: Math.min(limit, total), sentinel };
}
