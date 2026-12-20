// What the MCP server's tools return for an Item or a listing, whichever site
// it is on. `truescore` and `positivePct` are the numbers the extension shows:
// netScore's score and the net-positive share (5★ minus 1★, of all reviews);
// null where the site has no ratings to score (a Reddit thread).

export interface McpReview {
  rating: number;
  title?: string;
  text?: string;
  // Whatever the site says about the reviewer or the bought variant ("Blue belt · age 26-32").
  meta?: string;
  date?: string;
}

export interface McpItem {
  site: string;
  url: string;
  name?: string;
  truescore: number | null;
  positivePct: number | null;
  reviewCount: number;
  // Rating counts in ascending order, on the site's scale.
  stars?: number[];
  // The reviews the extension reads, newest first unless `reviewsNote` says otherwise.
  reviews: McpReview[];
  reviewsNote?: string;
  // Whatever else the extension shows for the Item: sub-ratings, a value-for-money
  // read, per-variant scores, a traveler-type split. Labels as the extension words them.
  facts?: Record<string, string | number | null>;
  // Facts still being worked out in the background: reading the Item again in a minute or two gets them.
  pending?: string[];
}

// A search of an Item's reviews, as the extension's review search runs it: the
// site's own search where it has one, otherwise a match over the reviews read.
export interface McpSearch {
  query: string;
  matches: number;
  truescore: number | null;
  positivePct: number | null;
  reviews: McpReview[];
}

export interface McpListEntry {
  name: string;
  url: string;
  truescore: number | null;
  positivePct: number | null;
  reviewCount: number;
}

export interface McpList {
  site: string;
  url: string;
  items: McpListEntry[];
  note?: string;
}

export type McpLookup = { type: 'item'; item: McpItem } | { type: 'list'; list: McpList };

// A site's server-side reading. Readers that need the page call loadPage (page.ts),
// which loads the URL's HTML into the worker's document and location, as the
// content script would see them.
export interface McpSite {
  name: string;
  matches: (url: URL) => boolean;
  item?: (url: URL) => Promise<McpItem>;
  list?: (url: URL) => Promise<McpList>;
  // The site's own review search, when it has one; without it the worker matches the query over item()'s reviews.
  search?: (url: URL, query: string) => Promise<McpSearch>;
  // Whether a URL is a listing (search, collection, category) rather than an Item.
  isList?: (url: URL) => boolean;
}

export const scoreFields = (s: { score: number; nps: number } | null) => ({
  truescore: s ? s.score : null,
  positivePct: s && Number.isFinite(s.nps) ? Math.round(s.nps) : null,
});
