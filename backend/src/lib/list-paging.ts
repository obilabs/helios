/**
 * Read every page of a Google or Microsoft list.
 *
 * Google answers a list one page at a time with a `nextPageToken`; Microsoft
 * Graph with an `@odata.nextLink`. A caller that reads only the first page sees
 * a partial list as if it were the whole one: a leaver stays in every group past
 * the first page, a count stops at the page size.
 *
 * `fetchPage` gets the cursor for the page to read (undefined for the first) and
 * returns that page's items and the cursor for the next, if any. A page that
 * fails throws, and so does this: the caller never gets part of a list. A list
 * that keeps going past `maxPages` throws too, rather than loop for ever.
 */
export const MAX_LIST_PAGES = 1000;

export interface ListPage<T> {
  items?: T[] | null;
  next?: string | null;
}

export async function readAllPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<ListPage<T>>,
  what = 'items',
  maxPages = MAX_LIST_PAGES,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let pages = 1; ; pages++) {
    const page = await fetchPage(cursor);
    all.push(...(page.items ?? []));
    cursor = page.next || undefined;
    if (!cursor) return all;
    if (pages >= maxPages) {
      throw new Error(`The list of ${what} went past ${maxPages} pages; stopped rather than return part of it`);
    }
  }
}
