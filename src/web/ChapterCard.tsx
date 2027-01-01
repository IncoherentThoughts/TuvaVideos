// A Favorite Chapter on the Favorites grid: a card the size of the Library's, showing the frame at the Chapter's start
// and where in the Video that is. It opens the Video there.
import type { ChapterDto, VideoDto } from "../shared/types";
import { Link, playHref } from "./router";
import { StripFrame } from "./Timeline";
import { SendToTvButton } from "./sendToTv";
import { AvailabilityIcon, FavoriteBadge, HomeMark, NotHereMark, Poster, fmtDuration } from "./ui";
import { isNotHere, isOnHome } from "../shared/presence";

export function ChapterCard({ video: v, chapter: c, onOpen }: { video: VideoDto; chapter: ChapterDto; onOpen: () => void }) {
  // The corner marks follow the Library's Card.
  const notHere = isNotHere(v);
  const onHome = isOnHome(v);
  const pos = v.durationS ? Math.min(100, Math.max(0, (c.startS / v.durationS) * 100)) : 0;
  return (
    <Link href={playHref(v.id, c.startS)} class={`card favch${notHere ? " nothere" : ""}${onHome ? " onhome" : ""}`} data-item="" data-id={c.id} data-fav-kind="chapter" onClickCapture={(e: MouseEvent) => !(e.target as Element).closest?.(".tvb") && onOpen()}>
      {v.thumbnail?.strip && v.durationS ? (
        <div class={`thumb${v.available || onHome ? "" : " unavail"}`}>
          <StripFrame video={v} t={c.startS} width="100%" />
        </div>
      ) : (
        <Poster video={v} />
      )}
      {notHere && <NotHereMark />}
      {onHome && <HomeMark server={v.home?.server} />}
      <div class="card-tv">
        <SendToTvButton video={v} class="tvb" at={() => c.startS} />
      </div>
      <div class="posbar" title={`${fmtDuration(c.startS)} of ${fmtDuration(v.durationS)}`}>
        <i style={{ width: `${pos}%` }} />
        <b style={{ left: `${pos}%` }} />
      </div>
      <div class="ttl">
        <FavoriteBadge />
        {c.title}
      </div>
      <div class="sub" title={v.title}>{v.title}</div>
      <div class="meta">
        {!notHere && !onHome && v.availability !== "local" && <AvailabilityIcon availability={v.availability} />}
        <span>chapter</span>
        <span>{fmtDuration(c.startS)}</span>
      </div>
    </Link>
  );
}
