// The Send to TV button (tv-spec 12.5): on cards, on the search dropdown's rows and under the Player. One connected TV
// that can play the Video: a press sends at once; several: a menu of names. The result is a toast.
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { VideoDto } from "../shared/types";
import { api, apiError } from "./data";
import { createTvPoll, sendLabel, tvsFor } from "./sendToTvState";
import { TvIcon } from "./ui";

const poll = createTvPoll({
  list: () => api.sendTvs().then((r) => r.tvs),
  visible: () => document.visibilityState === "visible",
  watch: (f) => (document.addEventListener("visibilitychange", f), () => document.removeEventListener("visibilitychange", f)),
  later: (f, ms) => {
    const t = setTimeout(f, ms);
    return () => clearTimeout(t);
  },
});

function useTvs() {
  const [tvs, setTvs] = useState(poll.current);
  useEffect(() => {
    const off = poll.subscribe(() => setTvs(poll.current()));
    setTvs(poll.current()); // it may have changed between the render and here
    return off;
  }, []);
  return tvs;
}

// ---- the toast ----------------------------------------------------------------------------------------------------
// Apart from the button: a card or a dropdown row may be gone by the time the answer arrives.

interface Toast {
  n: number;
  text: string;
  error: boolean;
}

let toast: Toast | null = null;
let showToast: (t: Toast | null) => void = () => {};

function tell(text: string, error = false) {
  toast = { n: (toast?.n ?? 0) + 1, text, error };
  showToast(toast);
}

export function TvToast() {
  const [t, setT] = useState(toast);
  useEffect(() => {
    showToast = setT;
    return () => void (showToast = () => {});
  }, []);
  useEffect(() => {
    if (!t) return;
    const h = setTimeout(() => setT(null), t.error ? 8000 : 4000);
    return () => clearTimeout(h);
  }, [t?.n]);
  if (!t) return null;
  return (
    <div class={`toast tv-toast${t.error ? " bad" : ""}`} key={t.n} role={t.error ? "alert" : "status"}>
      {t.text}
    </div>
  );
}

// ---- the button ---------------------------------------------------------------------------------------------------

// Inside a card's link or a dropdown row: never open it.
const stop = (e: Event) => {
  e.preventDefault();
  e.stopPropagation();
};

interface Props {
  video: Pick<VideoDto, "id" | "available" | "homeCopies">;
  /** Where the TV starts, asked at the send; null: the TV's Resume position. */
  at: () => number | null;
  class: string;
  /** At the press (the Player takes the keyboard back). */
  onPress?: () => void;
  /** After the TV took it. */
  onSent?: () => void;
}

export function SendToTvButton({ video, at, class: cls, onPress, onSent }: Props) {
  const tvs = tvsFor(video, useTvs());
  const [menu, setMenu] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const busy = useRef(false);
  const several = tvs.length > 1;
  useEffect(() => {
    if (!several) setMenu(false);
  }, [several]);
  if (!tvs.length) return null;

  const send = async (tv: string) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const r = await api.sendToTv(tv, video.id, at());
      tell(`Playing on ${r.name}`);
      onSent?.();
    } catch (e) {
      tell(apiError(e), true);
      void poll.refresh();
    } finally {
      busy.current = false;
    }
  };
  const label = sendLabel(tvs);
  return (
    <>
      <button
        type="button"
        ref={btn}
        class={`${cls}${menu ? " on" : ""}`}
        aria-label={label}
        title={label}
        aria-haspopup={several ? "menu" : undefined}
        aria-expanded={several ? menu : undefined}
        onClick={(e) => {
          stop(e);
          onPress?.();
          if (several) setMenu(!menu);
          else void send(tvs[0]!.id);
        }}
      >
        <TvIcon />
      </button>
      {menu &&
        several &&
        createPortal(
          <TvMenu
            anchor={btn.current}
            tvs={tvs}
            onClose={(refocus) => {
              setMenu(false);
              if (refocus) btn.current?.focus({ preventScroll: true });
            }}
            onPick={(id) => {
              setMenu(false);
              // back to the button, unless the press handed the keyboard elsewhere (the Player)
              if (onPress) onPress();
              else btn.current?.focus({ preventScroll: true });
              void send(id);
            }}
          />,
          document.body,
        )}
    </>
  );
}

/** The names, in a portal: a card's `content-visibility` would clip it. */
function TvMenu({ anchor, tvs, onPick, onClose }: { anchor: HTMLElement | null; tvs: { id: string; name: string; server: "here" | "home"; serverName: string }[]; onPick: (id: string) => void; onClose: (refocus: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const items = () => Array.from(box.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
  // under the button, or over it where the window ends
  useLayoutEffect(() => {
    const el = box.current;
    const r = anchor?.getBoundingClientRect();
    if (!el || !r) return;
    const top = r.bottom + 4 + el.offsetHeight > innerHeight - 8 ? r.top - 4 - el.offsetHeight : r.bottom + 4;
    el.style.top = `${Math.max(8, top)}px`;
    el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 8 - el.offsetWidth))}px`;
    items()[0]?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor?.contains(t)) onClose(false);
    };
    const scroll = () => onClose(false);
    document.addEventListener("mousedown", down, true);
    window.addEventListener("scroll", scroll, true);
    return () => {
      document.removeEventListener("mousedown", down, true);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [anchor, onClose]);
  // twins in the menu: say which Mac each is on
  const twoServers = new Set(tvs.map((t) => t.server)).size > 1;
  return (
    <div
      class="menu tv-pick"
      ref={box}
      role="menu"
      aria-label="Play on a TV"
      // the search dropdown closes on a press outside it; this menu is part of it
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation(); // the arrows are the menu's: not the grid's, not the Player's
        if (e.key === "Escape" || e.key === "Tab") return void (e.preventDefault(), onClose(true));
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const all = items();
        const i = all.indexOf(document.activeElement as HTMLButtonElement);
        all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
      }}
    >
      {tvs.map((t) => (
        <button type="button" role="menuitem" key={t.id} onClick={(e) => (stop(e), onPick(t.id))}>
          {t.name}
          {twoServers && <span class="dim"> · {t.serverName}</span>}
        </button>
      ))}
    </div>
  );
}
