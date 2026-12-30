// How a Mac's companion says it is one when it asks its Home Server (docs/home-server-spec.md §3.2): a header with the
// computer name on its server-to-server requests. The Library Server reads it for the Allow prompt.
import { computerName } from "./libraryServerHealth";

export const MAC_HEADER = "x-tuva-mac";
const NAME_MAX = 40;

/** The request headers of a companion's call, with its own added. Percent-encoded: a computer name is any text. */
export function companionHeaders(init?: HeadersInit): Record<string, string> {
  return { ...(init as Record<string, string> | undefined), [MAC_HEADER]: encodeURIComponent(computerName()) };
}

/** A computer name from another machine, safe to show: no control or direction characters, one line, at most 40. */
export function cleanMacName(raw: string): string {
  const s = raw.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return [...s].slice(0, NAME_MAX).join("").trim() || "Mac";
}

/** The computer name a companion sent, else null. A browser's page never counts: a request with any Origin is one. */
export function companionName(req: Request): string | null {
  const v = req.headers.get(MAC_HEADER);
  if (v == null || req.headers.has("origin")) return null;
  let name = v.slice(0, 1000);
  try {
    name = decodeURIComponent(name);
  } catch {}
  return cleanMacName(name);
}
