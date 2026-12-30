import { describe, expect, test } from "bun:test";
import { createScrollKeeper } from "../src/web/scrollKeep";
import { windowSize, WINDOW_STEP } from "../src/web/windowed";

/** A browser history of entries and a page whose height cuts off where it can scroll to. */
function page() {
  const entries: unknown[] = [null];
  let i = 0;
  let y = 0;
  let height = 10_000;
  let grew = 0; // how far the drawn items sit below where they were
  const k = createScrollKeeper({
    state: () => entries[i],
    save: (s) => (entries[i] = s),
    y: () => y,
    to: (n) => (y = Math.min(n, height)),
    anchor: () => ({ id: `item${y}`, top: 10 }),
    align: () => ((y += grew), (grew = 0)),
    frame: (f) => f(),
  });
  return {
    k,
    get y() {
      return y;
    },
    scroll: (n: number) => ((y = Math.min(n, height)), k.scrolled()),
    tall: (n: number) => ((height = n), (y = Math.min(y, n))),
    push() {
      k.leave();
      entries.splice(++i, entries.length, null);
      y = 0;
    },
    go(d: number) {
      i += d;
      y = 0; // the page is short until its rows arrive
      height = 0;
      k.arrive();
    },
    rows: (n = 10_000) => ((height = n), k.restore()),
    grow: (n: number) => (grew = n),
  };
}

describe("the scroll position kept per history entry", () => {
  test("Back and Forward return to the same place once the rows are drawn", () => {
    const p = page();
    p.scroll(5000);
    p.push();
    p.tall(10_000);
    p.scroll(700);
    p.k.flush();
    p.go(-1);
    p.k.scrolled(); // the browser clamping the short page must not overwrite what is kept
    p.k.flush();
    p.rows();
    expect(p.y).toBe(5000);
    p.go(1);
    p.rows();
    expect(p.y).toBe(700);
  });

  test("the item that was at the top goes back to its place when the items above came out another height", () => {
    const p = page();
    p.scroll(5000);
    p.push();
    p.go(-1);
    p.grow(280);
    p.rows();
    expect(p.y).toBe(5280);
  });

  test("a fresh visit starts at the top", () => {
    const p = page();
    p.scroll(5000);
    p.push();
    p.rows();
    expect(p.y).toBe(0);
  });

  test("a list that became shorter goes as far as it can", () => {
    const p = page();
    p.scroll(5000);
    p.push();
    p.go(-1);
    p.rows(3000);
    expect(p.y).toBe(3000);
  });

  test("a user who moved before the rows arrived is left where they are, and it is restored once", () => {
    const p = page();
    p.scroll(5000);
    p.push();
    p.go(-1);
    p.k.touched();
    p.rows();
    expect(p.y).toBe(0);
    p.go(1);
    p.go(-1);
    p.rows();
    p.scroll(100);
    p.k.restore();
    expect(p.y).toBe(100);
  });
});

describe("the grid's window size", () => {
  const held = { key: "a", n: 480 };
  test("is the one held while the list is the same", () => {
    expect(windowSize(held, "a", WINDOW_STEP, false, { window: 96 })).toBe(480);
  });
  test("comes from the history entry when the list changes (Back after a filter)", () => {
    expect(windowSize(held, "b", WINDOW_STEP, false, { window: 672 })).toBe(672);
  });
  test("starts over for a new entry, and for a local list", () => {
    expect(windowSize(held, "b", WINDOW_STEP, false, null)).toBe(WINDOW_STEP);
    expect(windowSize(held, "b", 25, true, { window: 672 })).toBe(25);
  });
});
