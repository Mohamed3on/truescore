import { netScore } from '@truescore/gmaps-shared';
import * as z from 'zod/mini';
import { readFile, stat } from 'node:fs/promises';
import { fetchReviewNodes, getCurrentBookStats, getEmbeddedReviews, makeReviewSearch, recentStatsOf, toReview, useCredentials, type BookStats, type GrReview, type RecentStats } from '../../shared/goodreads';
import { GR_LIBRARY } from '../../shared/goodreads-library';
import { fetchRecentStats, findSimilarPicks as findBetterPicks, getBookShelves, libraryShelving, pickShelf, useViewerShelving } from '../../shared/goodreads-picks';
import { histogramCounts, IMDB_BREAKDOWN, scoreOf, similarPicks, type Score } from '../../shared/imdb';
import { calculateCombinedScore, extractRuntime, extractSlugFromUrl, extractYear, fetchImdbRatings, fetchReviewPageText, findSimilarPicks, judgePick, LBX_CONFIG, parseRatings, readRecentReviews, recentBar, tallyPages, throttledFetch } from '../../shared/letterboxd';
import { couldReach, rankPicks } from '../../shared/better-picks';
import { cacheGet, cacheSet, storeDel } from '../../shared/cache';
import { adjust } from '../../shared/recency';
import { queryTerms, ratingStats } from '../../shared/review-search';
import { addCommas } from '../../shared/utils';
import { loadPage } from '../page';
import type { McpItem, McpReview, McpSearch, McpSite } from '../types';

// --- Goodreads ---------------------------------------------------------------
// The book page's own data (all-time stars) and its API key, which runs
// Goodreads' review endpoint signed out: the newest 100 written reviews, and its
// full-text search over all of them. Better picks scan the book's shelf as the
// extension does, with the owner's shelves and stars from the library it sends.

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

// The owner's library as the extension last sent it (see /api/goodreads/library), reread when it changes.
const LIBRARY_PATH = process.env.TRUESCORE_GR_LIBRARY;
const SYNCED = z.extend(GR_LIBRARY, { at: z.number() });

type Synced = { mtime: number; library: z.infer<typeof SYNCED> | null };

let synced: Synced = { mtime: -1, library: null };

const syncedLibrary = async () => {
  const mtime = LIBRARY_PATH ? await stat(LIBRARY_PATH).then((s) => s.mtimeMs, () => 0) : 0;

  if (mtime !== synced.mtime) {
    const text = mtime ? await readFile(LIBRARY_PATH!, 'utf8').catch(() => '') : '';
    const parsed = SYNCED.safeParse((() => { try { return JSON.parse(text); } catch { return null; } })());
    synced = { mtime, library: parsed.success ? parsed.data : null };
  }

  return synced.library;
};

const statusNote = (status: string | null) => (status === 'to-read' ? ' (on your Want to Read)' : status === 'reading' ? ' (you’re reading it)' : '');

// Better picks in the book's shelf, as the extension lists them: best adjusted first, the
// ones that beat this book's adjusted score, without the books the owner has read.
const goodreadsPicks = async (bookUrl: string, stats: BookStats, recentRatio: number | null): Promise<Record<string, string | number | null>> => {
  const library = await syncedLibrary();
  useViewerShelving(library && libraryShelving(library.books));
  // The shelf caches carry the owner's shelves and stars (see viewerKey): a newer library starts them afresh.
  const scope = library ? `mcp-${library.at}` : 'anonymous';

  const history = library
    ? `Books on your Read shelf or that you rated are left out (your library of ${library.books.length} books, as the extension last sent it).`
    : 'The extension hasn’t sent your library yet, so books you’ve read aren’t left out.';

  const shelves = await getBookShelves(bookUrl);
  const shelf = shelves.length ? await pickShelf(shelves, scope) : null;

  if (!shelf) return { 'Better picks': shelves.length ? 'No usable shelf for this book.' : 'No shelves found for this book.', 'Better picks history': history };

  const result = await findBetterPicks({
    originalBookURL: bookUrl,
    refWorkId: stats.workId,
    shelf,
    viewerScope: scope,
    threshold: adjust(stats.score, recentRatio),
    refScore: stats.score,
    refAvgRating: stats.avgRating,
    refRatingsCount: stats.ratingsCount,
  });

  const ratios = await Promise.all(result.qualifying.map((pick) => fetchRecentStats(pick.workId).then((r) => r.ratio, () => null)));
  const ranking = rankPicks({ score: stats.score, ratio: recentRatio }, result.qualifying.map((pick, i) => ({ key: pick.bookId, item: pick, score: pick.score, ratio: ratios[i] })));
  const shown = ranking.threshold == null ? ranking.ranked : ranking.passed;

  return {
    'Better picks': shown.map(({ item, adjusted, ratio }) => [
      `${item.title}${item.author ? ` by ${item.author}` : ''}: ${adjusted == null ? '?' : addCommas(adjusted)}`,
      ratio == null ? '' : `, recent ${pct(ratio)}`,
      statusNote(item.status),
      `, goodreads.com/book/show/${item.bookId}`,
    ].join('')).join('; ') || 'Nothing on its shelf beats it.',
    'Better picks shelf': `${shelf} (goodreads.com/shelf/show/${shelf})`,
    'Better picks judged by': ranking.threshold == null ? 'Nothing: this book’s recent % is unknown, so the picks are unjudged.' : `This book’s adjusted score, ${addCommas(ranking.threshold)}.`,
    'Better picks history': history,
  };
};

// As Letterboxd's: the answer waits this long for the picks, then reports them pending.
const GR_PICKS_WAIT_MS = 1500;
const scans = new Map<string, Promise<Record<string, string | number | null>>>();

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
    const book = url.href.replace(/[?#].*$/, '');
    let scan = scans.get(book);

    if (!scan) {
      scan = goodreadsPicks(book, stats, recentRatio).catch(() => ({ 'Better picks': 'The shelf scan failed.' }));
      scans.set(book, scan);
      scan.finally(() => scans.delete(book));
    }

    const picks = await Promise.race([scan, new Promise<null>((resolve) => setTimeout(resolve, GR_PICKS_WAIT_MS, null))]);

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
        ...picks ?? { 'Better picks': 'Still being worked out: the book’s shelf is being read and scored.' },
      },
      ...!picks && { pending: ['Better picks'] },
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
      stars: histogram,
      reviews: [],
      reviewsNote: 'Based on every IMDb rating. Net positive is the share of 9–10 ratings minus the share of 1–2 ratings.',
      facts: {
        'IMDb rating': title.ratingsSummary?.aggregateRating ?? null,
        'Ratings 1★–10★': histogram.join(', '),
        'Similar titles that score as well or better': picks.join('; ') || (similar.length ? 'Nothing similar scores as well.' : null),
      },
    };
  },
};

// --- Letterboxd --------------------------------------------------------------
// The film page's script: its ratings chart (a CSI include) with IMDb's votes folded
// in for the all-time score, adjusted by how the newest ratings run; the newest
// reviews with prose, which its summary, Ask and search read; and Similar Picks, the
// films on its most popular list that score higher, less the owner's watched films (the
// relay reads Letterboxd signed in). Ignored picks and the minimum year stay in the extension.

// How long an answer waits for Similar Picks once the rest is in. A film whose neighbours
// aren't cached yet reads ~1,000 pages for them (a minute or more), so the crawl carries
// on in the background, caching each film as it goes, and a later read gets the picks.
const PICKS_WAIT_MS = 1500;
const crawls = new Map<string, Promise<Record<string, string | number | null>>>();

// A crawl under way in the other worker, marked in the storage they share, so a film read
// twice is crawled once. It names the server process: one left by a restart mid-crawl
// is ignored, and one left by a worker dying mid-crawl expires on its own.
const crawlMark = (slug: string) => `mcp_lbx_crawl_${slug}`;
const CRAWL_MARK_MS = 5 * 60 * 1000;

// The film's own pages go ahead of a crawl's (lower runs sooner): its score is the answer.
const FIRST = -1;

// A review's full text, kept: it never changes. One try, no retries: Letterboxd answers a burst
// of these with 429s for seconds, and the review's cut text (~450 characters) stands in.
const TEXT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const fullTextOf = async (url: string): Promise<string> => {
  const key = `mcp_lbx_text_${url}`;
  const kept = z.string().safeParse(await cacheGet(key, TEXT_KEEP_MS));

  if (kept.success) return kept.data;
  const res = await fetch(url, { credentials: 'include' });

  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  cacheSet(key, text);

  return text;
};

type Film = { slug: string; name: string; year?: string | null; score: number; fetchFailed?: boolean };

// "★★★½" for a rating on the 10-point scale.
const halfStars = (rating: number) => `${'★'.repeat(Math.floor(rating / 2))}${rating % 2 ? '½' : ''}`;
const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;

// The films that score higher than the current one, best first, as the extension's Similar Picks list them.
const similarPicksFacts = async (crawl: ReturnType<typeof findSimilarPicks> | null, current: { score: number; ratio: number | null; adjusted: number | null }): Promise<Record<string, string | number | null>> => {
  if (!crawl) return { 'Similar Picks': 'No runtime on the film page, so the extension shows no Similar Picks.' };
  const found = await crawl;

  if (found.error) return { 'Similar Picks': 'The similar-films crawl failed.' };
  const list = found.listName && found.listLink ? `${found.listName} (letterboxd.com${found.listLink})` : null;
  const threshold = current.adjusted;
  // SAFETY: the crawl's candidates are the film rows it builds, each with these fields.
  const films = (found.films as Film[]).filter((f) => couldReach(threshold, f.score, f.fetchFailed));

  if (threshold == null || !films.length) {
    return { 'Similar Picks': films.length ? 'Not enough data on this film to compare similar picks.' : 'Nothing similar scores higher.', 'Similar Picks list': list };
  }

  const bar = recentBar(current.ratio!);
  const judged = await Promise.all(films.map(async (film, i) => ({ film, ...await judgePick(film, current, threshold, bar, i + 1) })));
  const picks = judged.filter((j) => j.pick.passes).sort((x, y) => (y.adjusted ?? -Infinity) - (x.adjusted ?? -Infinity));

  return {
    'Similar Picks': picks.map(({ film, pick, adjusted, observed }) => [
      `${film.name}${film.year ? ` (${film.year})` : ''}: ${adjusted == null || pick.unresolved ? '?' : addCommas(adjusted)}`,
      observed == null ? '' : `, recent ${pct(observed)}${observed < bar ? ' (short of this film’s)' : ''}`,
      `, letterboxd.com/film/${film.slug}/`,
    ].join('')).join('; ') || 'Nothing similar scores higher.',
    'Similar Picks list': list,
    'Similar films that didn’t reach this one': judged.length - picks.length,
  };
};

const letterboxd: McpSite = {
  name: 'Letterboxd',
  matches: (url) => /(^|\.)letterboxd\.com$/.test(url.hostname),
  item: async (url): Promise<McpItem> => {
    const slug = extractSlugFromUrl(url.pathname);

    if (!slug) throw new Error('TrueScore reads Letterboxd film pages (/film/…) only');
    const filmUrl = `https://letterboxd.com/film/${slug}/`;
    await loadPage(filmUrl);
    const runtime = extractRuntime(document);
    const imdbLink = document.querySelector('a[href*="imdb.com/title"]')?.getAttribute('href') || null;
    // Started as the content script starts them: the picks' crawl, then the newest reviews' pages.
    const elsewhere = !crawls.has(slug) && (await cacheGet(crawlMark(slug), CRAWL_MARK_MS)) === process.pid;
    const crawling = crawls.has(slug) || elsewhere;
    const found = runtime && !crawling ? findSimilarPicks(slug, runtime, () => {}, new Set()) : null;

    if (found) cacheSet(crawlMark(slug), process.pid);
    const pages = Promise.all(Array.from({ length: LBX_CONFIG.RECENT_RATING_PAGES }, (_, i) => fetchReviewPageText(slug, i + 1, FIRST).catch(() => '')));

    const [chart, [imdb]] = await Promise.all([
      throttledFetch(`/csi/film/${slug}/rating-histogram/`, { credentials: 'include' }, FIRST).then((r) => r.text()),
      fetchImdbRatings([imdbLink]),
    ]);

    const ratings = parseRatings(new DOMParser().parseFromString(chart, 'text/html'));

    if (!ratings.length) throw new Error(`No ratings on Letterboxd for ${slug}`);
    // A failed IMDb fetch leaves a Letterboxd-only score, on another scale: no reference for picks.
    const { score, ratio: allTime } = calculateCombinedScore(ratings, imdb?.imdbScore, imdb?.imdbTotal);
    const read = await pages;
    const recent = tallyPages(read);
    const adjusted = adjust(score, recent.ratio);
    const current = imdb ? { score, ratio: recent.ratio, adjusted } : { score, ratio: null, adjusted: null };

    if (!crawling) {
      const crawl = similarPicksFacts(found, current).catch(() => ({ 'Similar Picks': 'The similar-films crawl failed.' }));
      crawls.set(slug, crawl);

      crawl.finally(() => {
        crawls.delete(slug);
        storeDel(crawlMark(slug));
      });
    }

    const [reviews, picks] = await Promise.all([
      readRecentReviews(read.slice(0, LBX_CONFIG.RECENT_REVIEW_PAGES), fullTextOf),
      elsewhere ? null : Promise.race([crawls.get(slug)!, new Promise<null>((resolve) => setTimeout(resolve, PICKS_WAIT_MS, null))]),
    ]);

    return {
      site: 'Letterboxd',
      url: filmUrl,
      name: [document.querySelector('h1.headline-1')?.textContent?.trim() || slug, extractYear(document) && `(${extractYear(document)})`].filter(Boolean).join(' '),
      truescore: adjusted ?? score,
      positivePct: Math.round((recent.ratio ?? allTime) * 100),
      reviewCount: ratings.reduce((sum, n) => sum + n, 0) + (imdb?.imdbTotal ?? 0),
      // Halves round up, as the extension's review cards show them: 4½★ and 5★ on 5, ½★ and 1★ on 1.
      reviews: reviews.map((r) => ({ rating: Math.round(r.rating / 2), text: r.text, meta: r.rating ? halfStars(r.rating) : 'unrated', date: r.date || undefined })),
      reviewsNote: [
        `The newest ${reviews.length} reviews with text on the first ${LBX_CONFIG.RECENT_REVIEW_PAGES} pages of Letterboxd's newest, as the extension's summary, Ask and search read them; stars rounded up to whole ones (meta has the half-stars, rating 0 = unrated).`,
        adjusted == null
          ? 'No recent ratings, so the TrueScore is the all-time one.'
          : `The TrueScore is the all-time score adjusted by the net loved share of the newest ${recent.total} ratings.`,
      ].join(' '),
      facts: {
        'All-time TrueScore': score,
        'All-time net loved %': Math.round(allTime * 100),
        'Recent net loved %': recent.ratio == null ? null : Math.round(recent.ratio * 100),
        'Newest ratings tallied': recent.total,
        'Net loved': imdb
          ? '4½–5★ minus ½–1★ (9–10 minus 1–2 on IMDb), over both sites’ ratings'
          : '4½–5★ minus ½–1★, over Letterboxd’s ratings (IMDb’s didn’t load)',
        'Letterboxd ratings ½★–5★': ratings.join(', '),
        'Letterboxd average': document.querySelector('meta[name="twitter:data2"]')?.getAttribute('content') ?? null,
        'Runtime (min)': runtime,
        ...picks ?? { 'Similar Picks': 'Still being worked out: the films similar to this one are being read and scored.' },
      },
      ...!picks && { pending: ['Similar Picks'] },
    };
  },
};

export const MEDIA_SITES: McpSite[] = [goodreads, imdb, letterboxd];
