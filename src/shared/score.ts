// The #12 scorer (spec 6.2). Pure. Lower is better.
//   exact 0 / prefix 1 / word-start 1.5 / contains 2, +3 for a match on an English title, +4 on an alternate title
//   or spelling, lyrics-only 5. Lyrics are searched only from 3 characters.
//   Failing an unbroken match, every query word may start a word of the text: side by side across punctuation counts
//   as unbroken; in order with words between adds 10, in any order adds 20, so those rank after every unbroken match.
import { foldQuery, foldText, SEGMENT_SEP, words } from "./fold";

export const LYRICS_ONLY_SCORE = 5;
export const LYRICS_MIN_CHARS = 3;
export const ENGLISH_PENALTY = 3;
export const ALTERNATE_PENALTY = 4;
export const IN_ORDER_TIER = 10;
export const SCATTERED_TIER = 20;

/** Score of one folded string against a folded needle; null when it does not contain it. */
export function scoreFolded(text: string, needle: string): number | null {
  if (!needle) return null;
  if (text === needle) return 0;
  if (text.startsWith(needle)) return 1;
  const i = text.indexOf(needle);
  if (i < 0) return scoreWords(words(text), words(needle));
  return i > 0 && /[\s\-'’"(/]/.test(text[i - 1]!) ? 1.5 : 2;
}

function scoreWords(have: string[], want: string[]): number | null {
  if (!want.length) return null;
  for (let i = 0; i + want.length <= have.length; i++) {
    if (!want.every((w, j) => have[i + j]!.startsWith(w))) continue;
    if (i > 0) return 1.5;
    return have.length === want.length && want.every((w, j) => have[j] === w) ? 0 : 1;
  }
  let next = 0;
  for (const h of have) if (next < want.length && h.startsWith(want[next]!)) next++;
  if (next === want.length) return IN_ORDER_TIER + 2;
  return want.every((w) => have.some((h) => h.startsWith(w))) ? SCATTERED_TIER + 2 : null;
}

/** The tier of a score: 0 unbroken, then IN_ORDER_TIER, SCATTERED_TIER. */
export const tierOf = (score: number) => Math.floor(score / IN_ORDER_TIER) * IN_ORDER_TIER;

/** Does this one string (unfolded) match the folded needle? */
export const textMatches = (text: string, needle: string) => scoreFolded(foldQuery(foldText(text)), needle) !== null;

/** Penalty by segment position for a Song row: name 0, English name +3, alternates +4. Other kinds: 0. */
export const songPenalty = (i: number) => (i === 0 ? 0 : i === 1 ? ENGLISH_PENALTY : ALTERNATE_PENALTY);
export const noPenalty = () => 0;
/** Video rows: segments 0-1 are the title and Latin title; 2+ are the linked Song's names (+3, like an English title). */
export const VIDEO_SONG_PENALTY = 3;
export const videoPenalty = (i: number) => (i <= 1 ? 0 : VIDEO_SONG_PENALTY);

/** Best score over the ` | `-separated segments of a `text_folded` value. */
export function scoreSegments(textFolded: string, needle: string, penalty: (segment: number) => number = noPenalty): number | null {
  let best: number | null = null;
  const segs = textFolded.split(SEGMENT_SEP);
  for (let i = 0; i < segs.length; i++) {
    const s = scoreFolded(segs[i]!, needle);
    if (s === null) continue;
    const adj = s + penalty(i);
    if (best === null || adj < best) best = adj;
  }
  return best;
}

export const lyricsSearchable = (needle: string) => needle.length >= LYRICS_MIN_CHARS;
