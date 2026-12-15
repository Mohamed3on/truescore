import { netScore } from '@truescore/gmaps-shared';
import * as z from 'zod/mini';
import { fetchReviewNodes, getCurrentBookStats, getEmbeddedReviews, makeReviewSearch, recentStatsOf, toReview, useCredentials, type GrReview, type RecentStats } from '../../shared/goodreads';
import { histogramCounts, IMDB_BREAKDOWN, scoreOf, similarPicks, type Score } from '../../shared/imdb';
import { adjust } from '../../shared/recency';
import { queryTerms, ratingStats } from '../../shared/review-search';
import { addCommas } from '../../shared/utils';
import { loadPage } from '../page';
import type { McpItem, McpReview, McpSearch, McpSite } from '../types';

// --- Goodreads ---------------------------------------------------------------
// The book page's own data (all-time stars) and its API key, which runs
// Goodreads' review endpoint signed out: the newest 100 written reviews, and its
// full-text search over all of them. Picks need the viewer's shelves, so they stay
// in the extension.

const reviewOf = (r: GrReview): McpReview => ({ rating: r.rating, text: r.body, date: r.date || undefined });

const loadBook = async (url: URL) => {
  if (!/\/book\/show\/\d+/.test(url.pathname)) throw new Error('TrueScore reads Goodreads book pages (/book/show/…) only');
  await loadPage(url.href);
  const stats = getCurrentBookStats();

  if (!stats) throw new Error('No ratings on that Goodreads page');
  useCredentials(stats);

  return stats;
};

// The Work's [1★ … 5★] counts, beside the stats parseBookNextData reads from it.
const starsOf = (workId: string): number[] | undefined => {
  try {
    const dist = JSON.parse(document.querySelector('#__NEXT_DATA__')?.textContent || '')?.props?.pageProps?.apolloState?.[`Work:${workId}`]?.stats?.ratingsCountDist;

    return Array.isArray(dist) && dist.length === 5 ? dist.map(Number) : undefined;
  } catch {
    return undefined;
  }
};

const goodreads: McpSite = {
  name: 'Goodreads',
  matches: (url) => /(^|\.)goodreads\.com$/.test(url.hostname),
  item: async (url) => {
    const stats = await loadBook(url);
    // The newest reviews with their text, as the summary reads them; their stars are the recent %'s.
    const fetched = await fetchReviewNodes(stats.workId, { withText: true }).catch(() => null);
    const recent: RecentStats | null = fetched && recentStatsOf(fetched.nodes, fetched.totalCount);
    const reviews = fetched?.nodes.length ? fetched.nodes.map(toReview) : getEmbeddedReviews();
    // The page's headline: the all-time score adjusted by the newest reviews' net loved
    // share, shown as "all-time % → recent %". Without the recent read the page shows
    // only the all-time share, and the all-time score stands in.
    const recentRatio = recent?.ratio ?? null;

    return {
      site: 'Goodreads',
      url: url.href,
      name: document.querySelector('[data-testid="bookTitle"]')?.textContent?.trim() || undefined,
      truescore: recentRatio == null ? stats.score : adjust(stats.score, recentRatio),
      positivePct: Math.round((recentRatio ?? stats.ratio) * 100),
      reviewCount: stats.ratingsCount,
      stars: starsOf(stats.workId),
      reviews: reviews.map(reviewOf),
      reviewsNote: [
        recent ? `The newest ${reviews.length} of ${recent.total} written reviews (Goodreads returns 100 at most).` : 'Goodreads\' review endpoint failed: these are the reviews embedded in the page.',
        recentRatio == null ? 'With no recent read, the TrueScore is the all-time one.' : `The TrueScore is the all-time score (all ${stats.ratingsCount} ratings) adjusted by their net loved share.`,
      ].join(' '),
      facts: {
        'Average rating': Number(stats.avgRating),
        'All-time TrueScore': stats.score,
        'All-time net loved %': Math.round(stats.ratio * 100),
        'Newest reviews with stars': recent?.rated ?? null,
        'Written reviews': recent?.total ?? null,
      },
    };
  },
  // Goodreads' own search over every review: one call per OR term, a term's count exact.
  search: async (url, query): Promise<McpSearch> => {
    const stats = await loadBook(url);
    const hit = await makeReviewSearch(stats.workId)(queryTerms(query));
    const reviews = hit.matches.map(reviewOf);
    const { nps, rated } = ratingStats(reviews.map((r) => r.rating));
    const net = reviews.filter((r) => r.rating === 5).length - reviews.filter((r) => r.rating === 1).length;

    return { query, matches: hit.total, truescore: rated ? netScore(net, rated) : null, positivePct: rated ? Math.round(nps) : null, reviews };
  },
};

// --- IMDb --------------------------------------------------------------------
// Title pages are walled off from servers, so everything comes from IMDb's
// GraphQL, as the extension's background fetches it. The "More like this" titles
// are the API's list, which can differ from the strip a signed-in page shows.

const TITLE = z.object({
  titleText: z.nullish(z.object({ text: z.string() })),
  titleType: z.nullish(z.object({ text: z.string() })),
  releaseYear: z.nullish(z.object({ year: z.number() })),
  ratingsSummary: z.nullish(z.object({ aggregateRating: z.nullish(z.number()) })),
  aggregateRatingsBreakdown: IMDB_BREAKDOWN,
});

const ANSWER = z.object({
  data: z.object({
    title: z.nullable(z.extend(TITLE, {
      moreLikeThisTitles: z.nullish(z.object({ edges: z.array(z.object({ node: z.extend(TITLE, { id: z.string() }) })) })),
    })),
  }),
});

const HISTOGRAM = 'aggregateRatingsBreakdown { histogram { histogramValues { rating voteCount } } }';
const FIELDS = `titleText { text } titleType { text } releaseYear { year } ratingsSummary { aggregateRating } ${HISTOGRAM}`;

const imdb: McpSite = {
  name: 'IMDb',
  matches: (url) => /(^|\.)imdb\.com$/.test(url.hostname),
  item: async (url): Promise<McpItem> => {
    const id = url.pathname.match(/\/title\/(tt\d+)/)?.[1];

    if (!id) throw new Error('TrueScore reads IMDb title pages (/title/tt…) only');

    const res = await fetch('https://caching.graphql.imdb.com/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-imdb-client-name': 'imdb-web-next-localized' },
      body: JSON.stringify({
        query: `query($id: ID!) { title(id: $id) { ${FIELDS} moreLikeThisTitles(first: 12) { edges { node { id ${FIELDS} } } } } }`,
        variables: { id },
      }),
    });

    if (!res.ok) throw new Error(`IMDb answered ${res.status}`);
    const title = ANSWER.parse(await res.json()).data.title;
    const histogram = title && histogramCounts(title.aggregateRatingsBreakdown);
    const score = scoreOf(histogram ?? undefined);

    if (!title || !histogram || !score) throw new Error(`No IMDb ratings for ${id}`);
    const similar = (title.moreLikeThisTitles?.edges ?? []).map(({ node }) => node);
    const all: Record<string, Score | null> = Object.fromEntries(similar.map((s) => [s.id, scoreOf(histogramCounts(s.aggregateRatingsBreakdown))]));

    const picks = similarPicks(score, similar, all).map((p) =>
      `${p.titleText?.text ?? p.id} (${[p.releaseYear?.year, p.titleType?.text, p.ratingsSummary?.aggregateRating != null && `★ ${p.ratingsSummary.aggregateRating}`].filter(Boolean).join(', ')}): ${addCommas(p.score)} (${Math.round(p.nps)}%), imdb.com/title/${p.id}/`);

    return {
      site: 'IMDb',
      url: url.href,
      name: [title.titleText?.text, title.releaseYear?.year && `(${title.releaseYear.year})`].filter(Boolean).join(' ') || id,
      truescore: score.score,
      positivePct: Math.round(score.nps),
      reviewCount: score.total,
      reviews: [],
      reviewsNote: 'The extension reads IMDb\'s rating histogram only, no review text. Net loved: 9–10★ minus 1–2★, over every rating.',
      facts: {
        'IMDb rating': title.ratingsSummary?.aggregateRating ?? null,
        'Ratings 1★–10★': histogram.join(', '),
        'Similar titles that score as well or better': picks.join('; ') || (similar.length ? 'Nothing similar scores as well.' : null),
      },
    };
  },
};

export const MEDIA_SITES: McpSite[] = [goodreads, imdb];
