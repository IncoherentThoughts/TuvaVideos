// The top bar's menus (Library Server, Home Server) close on a click outside their button and menu, and on Escape.
import { useEffect } from "preact/hooks";
import type { RefObject } from "preact";

/** `box` holds the menu's button (its first) and the menu. */
export function useDismiss(open: boolean, box: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // this Escape is the menu's alone: the page's own (the Player, a drawer, the search box) does not see it
      e.preventDefault();
      e.stopPropagation();
      // focus inside the menu would go with it
      if (box.current?.contains(document.activeElement)) box.current.querySelector("button")?.focus();
      close();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);
}
