// The list behind `/edits` (sharing-spec §4.8): the first page of `GET /api/edits` and the older ones asked for.
// One pager serves one set of filters; requests run one at a time, so each starts from what is shown.
import type { EditsPage } from "../shared/editHistory";

export function editsPager(fetchPage: (before?: string) => Promise<EditsPage>, show: (list: EditsPage) => void, fail: (e: Error) => void) {
  let shown: EditsPage | null = null;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  const queue = (read: () => Promise<EditsPage | null>) =>
    (chain = chain.then(async () => {
      if (closed) return;
      try {
        const list = await read();
        if (list && !closed) show((shown = list));
      } catch (e) {
        if (!closed) fail(e as Error);
      }
    }));
  const append = async (list: EditsPage): Promise<EditsPage> => {
    const page = await fetchPage(list.next!);
    return { ...page, entries: [...list.entries, ...page.entries] };
  };
  return {
    /** Reads the list again, down to the oldest Edit shown (new ones push it past the first page). */
    refresh: () =>
      queue(async () => {
        const oldest = shown?.entries.at(-1)?.createdAt;
        let list = await fetchPage();
        // a page never splits a timestamp, so `next <= oldest` means everything down to it is read
        while (oldest && list.next && list.next > oldest && !closed) list = await append(list);
        return list;
      }),
    /** "Older edits": one more page. */
    older: () => queue(async () => (shown?.next ? append(shown) : null)),
    /** The filters changed or the view is gone: whatever is still loading is dropped. */
    close: () => {
      closed = true;
    },
  };
}
