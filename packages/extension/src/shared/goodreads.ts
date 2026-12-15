
// Goodreads' book data and review endpoint, read alike by the book page's script
// (sites/goodreads.ts) and the MCP server's reader (mcp/sites/media.ts).
import { netScore } from '@truescore/gmaps-shared';
import { recentRatio } from './recency';
import { orSearch } from './review-search';
import { createThrottledFetcher } from './throttled-fetch';

/** How many Goodreads calls run at once, pages and the review endpoint each. */
export const MAX_CONCURRENCY = 15;

// =============================================================================
// Book page parsing
// =============================================================================

export type BookStats = {
  avgRating: string;
  ratingsCount: number;
  score: number;
  ratio: number;
  workId: string;
  jwtToken: string | null;
  apiKey: string | null;
};

export const parseBookNextData = (nextData: any): BookStats | null => {
  const apolloState = nextData?.props?.pageProps?.apolloState;

  if (!apolloState) return null;
  const workKey = Object.keys(apolloState).find(k => k.startsWith('Work:'));

  if (!workKey) return null;
  const stats = apolloState[workKey].stats;

  if (!stats) return null;
  const fiveStar = stats.ratingsCountDist?.[4] || 0;
  const oneStar = stats.ratingsCountDist?.[0] || 0;
  const total = stats.ratingsCount || 0;

  if (!total) return null;
  const scoreAbsolute = fiveStar - oneStar;
  const ratio = scoreAbsolute / total;

  return {
    avgRating: String(stats.averageRating),
    ratingsCount: total,
    score: netScore(scoreAbsolute, total),
    ratio,
    workId: workKey.replace('Work:', ''),
    jwtToken: nextData?.props?.pageProps?.jwtToken ?? null,
    apiKey: nextData?.props?.pageProps?.apiKey ?? null,
  };
};

export const getCurrentBookStats = (): BookStats | null => {
  const script = document.querySelector('#__NEXT_DATA__');

  if (!script?.textContent) return null;

  try { return parseBookNextData(JSON.parse(script.textContent)); } catch { return null; }
};

// =============================================================================
// Recent ratio (GraphQL)
// =============================================================================

const GRAPHQL_ENDPOINT = 'https://kxbwmqov6jgg3daaamb744ycu4.appsync-api.us-east-1.amazonaws.com/graphql';

// The endpoint gets a queue of its own: on the one the pages share, a Summarize, an
// Ask's Searches or a typed search waited behind every book page the picks scan had
// queued. It's another host, and takes a 40-call burst in its stride (see below).
const graphqlFetch = createThrottledFetcher(MAX_CONCURRENCY);

export type ReviewNode = { rating?: number | null; createdAt?: number | null; text?: string | null };

// The endpoint's ceiling — asking for more returns a null connection, not a bigger page.
export const REVIEW_PAGE_LIMIT = 100;

// The page's JWT (pageProps.jwtToken) lives five minutes, so a search typed after that
// answered "Token has expired." Goodreads' own client re-mints one from GET /authenticate
// (the bare token as text) on a 401; this mints a little early, once per expiry, and
// retries a request the endpoint still rejects with a fresh one. Signed out there is no
// JWT, and the page's public API key (pageProps.apiKey) — what Goodreads itself sends
// then — answers the same queries with the same data and the same headroom under a
// 40-call burst, so the endpoint serves every viewer.
const TOKEN_MARGIN_MS = 30_000;
let signedIn = false;
let sessionToken: string | null = null;
let apiKey: string | null = null;
let minting: Promise<string | null> | null = null;

const tokenExpiry = (token: string): number => {
  try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp * 1000; }
  catch { return 0; }
};

const mintToken = (): Promise<string | null> =>
  (minting ??= fetch('https://www.goodreads.com/authenticate', { credentials: 'include' })
    .then((res) => (res.ok ? res.text() : null), () => null)
    .then((text) => (sessionToken = text?.trim() || null))
    .finally(() => { minting = null; }));

/** The page's token while it has time left, else a freshly minted one. */
const getSessionToken = (): Promise<string | null> =>
  sessionToken && tokenExpiry(sessionToken) - Date.now() > TOKEN_MARGIN_MS ? Promise.resolve(sessionToken) : mintToken();

/** The page's credentials: its JWT while signed in, else its API key. */
export const useCredentials = (stats: BookStats) => {
  sessionToken = stats.jwtToken;
  apiKey = stats.apiKey;
  signedIn = !!stats.jwtToken;
};

/** The JWT while signed in, else the API key; null on a page that carries neither. */
const authHeaders = async (): Promise<Record<string, string> | null> => {
  const token = signedIn ? await getSessionToken() : null;

  return token ? { authorization: token } : apiKey ? { 'x-api-key': apiKey } : null;
};

/**
 * One getReviews call (newest first). `withText` also pulls the review prose for the AI
 * summary; `searchText` runs Goodreads' own full-text search across the *whole* review
 * corpus (see phraseQuery for its OR-vs-phrase syntax), with `totalCount` the exact
 * number of hits even when they overflow the single page we ask for.
 */
export const fetchReviewNodes = async (
  workId: string,
  { withText = false, searchText = '' }: { withText?: boolean; searchText?: string } = {},
): Promise<{ nodes: ReviewNode[]; totalCount: number }> => {
  const body = JSON.stringify({
    operationName: 'getReviews',
    variables: {
      filters: { resourceType: 'WORK', resourceId: workId, sort: 'NEWEST', ...(searchText && { searchText }) },
      pagination: { limit: REVIEW_PAGE_LIMIT },
    },
    query: `query getReviews($filters: BookReviewsFilterInput!, $pagination: PaginationInput) {
        getReviews(filters: $filters, pagination: $pagination) {
          totalCount
          edges { node { rating createdAt${withText ? ' text' : ''} } }
        }
      }`,
  });

  const request = async (auth: Record<string, string>) => {
    const res = await graphqlFetch(GRAPHQL_ENDPOINT, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json', ...auth },
      body,
    });

    return { ok: res.ok, data: await res.json() };
  };

  const auth = await authHeaders();

  if (!auth) throw new Error(`no Goodreads credentials for ${workId}`);
  let { ok, data } = await request(auth);

  if (data?.errors?.some((e: any) => e?.errorType === 'UnauthorizedException')) {
    // A fresh token first; failing that, the key if it wasn't what just failed.
    const fresh = signedIn ? await mintToken() : null;
    const retry: Record<string, string> | null = fresh ? { authorization: fresh } : apiKey && !('x-api-key' in auth) ? { 'x-api-key': apiKey } : null;

    if (retry) ({ ok, data } = await request(retry));
  }

  const getReviews = data?.data?.getReviews;

  // Throw on a throttled/error response so callers can tell a real fetch failure from a
  // genuinely empty result — an error body (429, GraphQL errors) would otherwise read as [].
  if (!ok || data?.errors || !getReviews) throw new Error(`getReviews failed on ${workId}`);

  // SAFETY: Goodreads' getReviews edges wrap nodes holding just the fields the query
  // asks for, and ReviewNode keeps every one of them optional.
  return {
    nodes: (getReviews.edges?.map((e: any) => e.node).filter(Boolean) as ReviewNode[]) || [],
    totalCount: getReviews.totalCount ?? 0,
  };
};

// The window is the Goodreads-specific part: the newest REVIEW_PAGE_LIMIT reviews, whatever
// their dates. For a popular book that is a few weeks; for a niche one, much of its history —
// and the old one-year cutoff only ever turned the niche book's small sample into no verdict.
// The polarity and the null contract come from shared/recency so every site answers
// "how recent-positive?" the same way.
export const recentRatioFromNodes = (nodes: ReviewNode[]): number | null =>
  recentRatio(nodes.flatMap((n) => (n.rating ? [n.rating] : [])));

/** `rated` is the sample the ratio stands on: the window's reviews that carry stars. */
export type RecentStats = { ratio: number | null; total: number; rated: number };

export const recentStatsOf = (nodes: ReviewNode[], totalCount: number): RecentStats =>
  ({ ratio: recentRatioFromNodes(nodes), total: totalCount, rated: nodes.filter((n) => n.rating).length });

export const stripReviewHtml = (html: string): string =>
  (new DOMParser().parseFromString(html.replace(/<br\s*\/?>/gi, ' '), 'text/html').body.textContent || '')
    .replace(/\s+/g, ' ').trim();

export interface GrReview { rating: number; body: string; date: string }

export const toReview = (n: ReviewNode): GrReview => ({
  rating: n.rating || 0,
  body: stripReviewHtml(n.text || ''),
  date: n.createdAt ? new Date(n.createdAt).toISOString().slice(0, 10) : '',
});

/** Reviews are server-rendered into __NEXT_DATA__ apolloState — a no-auth fallback when there's no GraphQL token. */
export const getEmbeddedReviews = (): GrReview[] => {
  const script = document.querySelector('#__NEXT_DATA__');

  if (!script?.textContent) return [];

  try {
    const apollo = JSON.parse(script.textContent)?.props?.pageProps?.apolloState || {};

    return Object.keys(apollo).filter((k) => k.startsWith('Review:')).map((k) => toReview(apollo[k]));
  } catch { return []; }
};

/**
 * Bare searchText ORs its tokens, so "chapter 8" would match every review mentioning
 * either word (113 of them). A LEADING UNBALANCED double quote switches the endpoint to
 * an exact phrase match — `"chapter 8` returns the 4 reviews that really say it, with an
 * exact totalCount and no effect on single words. A closing quote breaks it back to zero
 * results, so strip any the user typed and supply our own.
 */
const phraseQuery = (term: string) => `"${term.replace(/"/g, '')}`;

/**
 * Search every review of the book through Goodreads' own endpoint — one request per
 * ` OR ` term, results cached so backspacing doesn't refire them. A page with neither
 * credential has no endpoint to call, and filters the reviews embedded in the page instead.
 *
 * A single term's count is exact, but only the newest REVIEW_PAGE_LIMIT hits come back,
 * so a term with more matches than that has its %-positive read off that newest sample.
 */
export const makeReviewSearch = (workId: string) => orSearch(
  (t) => fetchReviewNodes(workId, { withText: true, searchText: phraseQuery(t) })
    .then(({ nodes, totalCount }) => ({ reviews: nodes.map(toReview), total: totalCount })),
  { text: (r) => r.body, date: (r) => r.date },
);

