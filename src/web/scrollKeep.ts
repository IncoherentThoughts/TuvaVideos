// Back and Forward return a list to where it was. The pages that fetch their rows are still short when the browser
// restores the scroll position, so the position is also kept in the history entry's state, and applied by the page
// once its rows are drawn (useRestoreScroll). A fresh visit has no state and starts at the top.
import { useLayoutEffect } from "preact/hooks";

const stateKey = "scroll";
const SETTLE_MS = 100;
/** Cards off screen have only an estimated height until drawn (content-visibility), so the item that was at the top
 *  is put back in its place over the first few frames. */
const ALIGN_FRAMES = 5;

/** The list item at the top of the screen, and where on the screen it was. */
export interface Anchor {
  id: string;
  top: number;
}

interface Place {
  y: number;
  at: Anchor | null;
}

export interface ScrollEnv {
  /** The current history entry's state, and writing it back. */
  state(): unknown;
  save(state: object): void;
  y(): number;
  to(y: number): void;
  anchor(): Anchor | null;
  /** Scroll so the anchor's item is where it was; nothing when it is gone. */
  align(at: Anchor): void;
  frame(f: () => void): void;
}

export function createScrollKeeper(env: ScrollEnv) {
  let wanted: Place | null = null;
  let applying: Place | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    // until the position is restored the page is short: what it shows now must not replace what is kept
    if (wanted) return;
    try {
      env.save({ ...(env.state() as object | null), [stateKey]: { y: env.y(), at: env.anchor() } satisfies Place });
    } catch {}
  };
  return {
    flush,
    scrolled() {
      clearTimeout(timer);
      timer = setTimeout(flush, SETTLE_MS);
    },
    /** Before an in-page navigation, while the old list is still on screen. */
    leave() {
      flush();
      wanted = null;
    },
    /** Back, Forward or a reload landed on an entry. */
    arrive() {
      clearTimeout(timer); // it belonged to the entry just left
      const p = (env.state() as { [stateKey]?: Place } | null)?.[stateKey];
      wanted = p && p.y > 0 ? { ...p } : null;
    },
    /** The user moved first: leave them there. */
    touched() {
      wanted = null;
    },
    restore() {
      const place = wanted;
      if (!place || place === applying) return;
      applying = place;
      env.to(place.y);
      let frames = 0;
      const step = () => {
        if (wanted !== place) return;
        if (place.at) env.align(place.at);
        if (place.at && ++frames < ALIGN_FRAMES) env.frame(step);
        else wanted = null;
      };
      step();
    },
  };
}

const items = () => Array.from(document.querySelectorAll<HTMLElement>("[data-item][data-id]"));

export const scrollKeeper = createScrollKeeper({
  state: () => history.state,
  save: (state) => history.replaceState(state, ""),
  y: () => window.scrollY,
  to: (y) => window.scrollTo(0, y),
  anchor: () => {
    for (const el of items()) {
      const { top } = el.getBoundingClientRect();
      if (top >= 0) return { id: el.dataset.id!, top };
    }
    return null;
  },
  align: ({ id, top }) => {
    const el = items().find((x) => x.dataset.id === id);
    const off = el ? el.getBoundingClientRect().top - top : 0;
    if (Math.abs(off) >= 1) window.scrollBy(0, off);
  },
  frame: (f) => void requestAnimationFrame(f),
});

if (typeof window !== "undefined") {
  // registered at import, ahead of the router's own popstate listeners
  window.addEventListener("popstate", () => scrollKeeper.arrive());
  window.addEventListener("scroll", () => scrollKeeper.scrolled(), { passive: true });
  for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(ev, () => scrollKeeper.touched(), { capture: true, passive: true });
  scrollKeeper.arrive();
}

/** `ready`: every row the page had when it was left is in the DOM. */
export function useRestoreScroll(ready: boolean) {
  useLayoutEffect(() => {
    if (ready) scrollKeeper.restore();
  });
}
