import { cacheGet, cacheSet } from './cache';
import { couldReach } from './better-picks';
import { createThrottledFetcher } from './throttled-fetch';
import { fetchReviewNodes, MAX_CONCURRENCY, parseBookNextData, recentStatsOf, type BookStats, type RecentStats } from './goodreads';
import { shelfScoreCacheTtl, type ShelfStatus, type ViewerShelving } from '../sites/goodreads-shelf-cache';
import type { GrLibrary } from './goodreads-library';

// Goodreads' Better picks, from shelf to scored candidates: the extension's book pages
// render them (sites/goodreads.ts) and the MCP server reports them (mcp/sites/media.ts).

export const DAY_MS = 24 * 60 * 60 * 1000;

export const GR_CONFIG = {
  BOOK_CACHE_MS: 14 * DAY_MS,
  /** A book page that can't be scored (gone, or served without stats) is left alone this long. */
  DEAD_BOOK_CACHE_MS: 3 * DAY_MS,
  /** The recent % moves with every new rating, so it is refreshed daily. */
  RECENT_CACHE_MS: 1 * DAY_MS,
  SHELVES_CACHE_MS: 7 * DAY_MS,
  /** Shelves that fill the shelves page (100, more behind it) are an established book's: their order holds. */
  FULL_SHELVES_CACHE_MS: 60 * DAY_MS,
  SHELF_PAGE_CACHE_MS: 7 * DAY_MS,
  PICKS_CACHE_MS: 7 * DAY_MS,
  SUMMARY_CACHE_MS: 14 * DAY_MS,
  PAGE_BATCH: 2,
  MAX_PAGES: 25,
  /** How many candidate shelves are scored at once while picking one: a full round of the fetcher. */
  SHELF_PROBE_BATCH: 15,
  AVG_RATING_TOLERANCE: 0.3,
  /** How many shelf-typical ratings the book's own average is weighed against (see shrunkAverage). */
  AVG_PRIOR_WEIGHT: 100,
  IGNORED_SHELF_THRESHOLD: -2,
  DEBUG: false,
};

export const debug = (...args: any[]) => CONFIG.DEBUG && console.log('[GR]', ...args);

const CONFIG = GR_CONFIG;

/**
 * A book's average, shrunk toward its shelf's as if `weight` typical ratings were
 * mixed in. A new book's first ratings come from its fans: 4.86 from seven readers
 * gated the non-fiction shelf at 4.56, whose top hundred books peak at 4.5, and left
 * one better pick. In the thousands of ratings the shrink is invisible; with no
 * shelf average to lean on the book's own stands.
 */
export const shrunkAverage = (avg: number, count: number, shelfAvg: number | null, weight: number): number =>
  shelfAvg === null ? avg : (avg * count + shelfAvg * weight) / (count + weight);

export const throttledFetch = createThrottledFetcher(
  MAX_CONCURRENCY,
  (url, options) => fetch(url, { credentials: 'include', ...options }),
);

export const fetchDoc = async (url: string): Promise<Document> => {
  const res = await throttledFetch(url);

  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);

  return new DOMParser().parseFromString(await res.text(), 'text/html');
};

export const getBookIdFromURL = (url: string): string | null =>
  url.match(/\/show\/(\d+)/)?.[1] ?? null;

// v2: v1 scores lost their sign (see netScore), so hated books read positive.
export const bookCacheKey = (id: string) => `gr_book_v2_${id}`;

/** The credentials are the page's, not the book's — only the live page's are ever used. */
export const cacheBookStats = (id: string, stats: BookStats) => cacheSet(bookCacheKey(id), { ...stats, jwtToken: null, apiKey: null });

export const deadBookKey = (id: string) => `gr_book_dead_v1_${id}`;

/** A book page that can't be scored for good — gone, or served without stats — as opposed to a fetch that merely failed. */
export class DeadBookError extends Error {}

export const getBookStatsFromURL = async (bookURL: string): Promise<BookStats> => {
  const id = getBookIdFromURL(bookURL);

  if (id) {
    const [cached, knownDead] = await Promise.all([cacheGet(bookCacheKey(id), CONFIG.BOOK_CACHE_MS), cacheGet(deadBookKey(id), CONFIG.DEAD_BOOK_CACHE_MS)]);

    if (cached) return cached;

    if (knownDead) throw new DeadBookError(bookURL);
  }

  const dead = (why: string) => {
    if (id) cacheSet(deadBookKey(id), true);

    return new DeadBookError(`${why} on ${bookURL}`);
  };

  const res = await throttledFetch(bookURL);

  if (res.status === 404 || res.status === 410) throw dead(`HTTP ${res.status}`);

  if (!res.ok) throw new Error(`HTTP ${res.status} on ${bookURL}`);
  const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
  const script = doc.querySelector('#__NEXT_DATA__');

  if (!script?.textContent) throw dead('no __NEXT_DATA__');
  const stats = parseBookNextData(JSON.parse(script.textContent));

  if (!stats) throw dead('no book stats');

  if (id) cacheBookStats(id, stats);

  return stats;
};

// One call per work per visit: a pick's starts the moment the picks scan scores it (see
// findSimilarPicks), and the list it lands in reads that same call — failure included,
// which leaves the view uncached, so the next visit retries.
export const recentStatsCalls = new Map<string, Promise<RecentStats>>();

/**
 * Recent-positive ratio plus the size of the book's review corpus, cached a day per work
 * so the reference and every pick it shares with other books pay for it once. Throws on
 * a failed fetch: a null ratio means "no recent ratings", never "couldn't look".
 */
export const fetchRecentStats = (workId: string): Promise<RecentStats> => {
  let pending = recentStatsCalls.get(workId);

  if (!pending) {
    pending = (async () => {
      // v3: earlier entries carried no sample size.
      const cacheKey = `gr_recent_v3_${workId}`;
      // SAFETY: this key only holds the RecentStats stored just below (v3 entries), or
      // null when absent or expired.
      const cached = (await cacheGet(cacheKey, CONFIG.RECENT_CACHE_MS)) as RecentStats | null;

      if (cached) return cached;
      const { nodes, totalCount } = await fetchReviewNodes(workId);
      const stats = recentStatsOf(nodes, totalCount);
      cacheSet(cacheKey, stats);

      return stats;
    })();
    recentStatsCalls.set(workId, pending);
  }

  return pending;
};

/** The reference's own recent stats; unknown (null, 0) on a failed fetch. */
export const getRecentStats = async (workId: string): Promise<RecentStats> => {
  try { return await fetchRecentStats(workId); } catch { return { ratio: null, total: 0, rated: 0 }; }
};

// =============================================================================
// Shelf selection
// =============================================================================

/** The book's shelves, most people first (the shelves page's order) — kept a week, two months once they fill the page. */
export const getBookShelves = async (bookURL: string): Promise<string[]> => {
  const id = getBookIdFromURL(bookURL);
  const cacheKey = id && `gr_shelves_v1_${id}`;

  const cached = cacheKey && (await cacheGet(cacheKey, (shelves: string[]) =>
    shelves.length >= 100 ? CONFIG.FULL_SHELVES_CACHE_MS : CONFIG.SHELVES_CACHE_MS));

  if (cached) return cached;
  const shelvesURL = bookURL.replace('/show/', '/shelves/').replace(/(?<=goodreads\.com)\/[a-z]{2}(?=\/book)/, '');
  const doc = await fetchDoc(shelvesURL);

  const shelves = Array.from(doc.querySelectorAll('a.mediumText'))
    .map(el => el.textContent?.trim() || '')
    .filter(Boolean);

  if (cacheKey && shelves.length) cacheSet(cacheKey, shelves);

  return shelves;
};

export type Candidate = {
  bookId: string;
  bookURL: string;
  title: string;
  author: string;
  cover: string;
  /** The viewer's own shelf for it, read off the row's Want-to-Read widget. */
  status: ShelfStatus;
  /** The viewer's own stars for it, 0 when unrated. */
  myRating: number;
  bookRating: string | null;
};

/** Read, or given up on: nothing to recommend. Stars alone count too — rating a book shelves it as read. */
export const isRead = (c: Candidate) => c.status === 'read' || c.status === 'dnf' || c.myRating > 0;

/** A shelf row worth scoring as a pick: unread, and averaging at least the scan's gate (see findSimilarPicks). */
export const isEligible = (c: Candidate, avgGate: number) => !isRead(c) && parseFloat(c.bookRating || '0') >= avgGate;

/** The shelf's own average, over the rows that show one. */
export const meanRating = (rows: Candidate[]): number | null => {
  const ratings = rows.flatMap((r) => {
    const rating = parseFloat(r.bookRating || '');

    return Number.isFinite(rating) ? [rating] : [];
  });

  return ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null;
};

export const SHELF_STATUS: Array<[string, ShelfStatus]> = [
  ['wtrStatusRead', 'read'], ['wtrStatusToRead', 'to-read'], ['wtrStatusReadingNow', 'reading'],
  ['wtrStatusDidNotFinish', 'dnf'], ['wtrStatusOtherShelf', 'other'],
];

export const parseShelfPage = (doc: Document): Candidate[] =>
  Array.from(doc.querySelectorAll<HTMLElement>('.leftContainer > .elementList')).map(row => {
    const titleEl = row.querySelector('.bookTitle');
    const href = titleEl?.getAttribute('href');

    if (!href) return null;
    const bookURL = new URL(href, 'https://www.goodreads.com').href;
    const bookId = getBookIdFromURL(bookURL);

    if (!bookId) return null;
    const title = titleEl!.textContent?.trim().replace(/\s+/g, ' ') || '';
    const author = row.querySelector('.authorName')?.textContent?.trim() || '';
    const cover = row.querySelector<HTMLImageElement>('img[src]')?.getAttribute('src') || '';

    const ratingText = Array.from(row.querySelectorAll('.greyText.smallText'))
      .map(e => e.textContent || '')
      .join(' ');

    const widget = row.querySelector('.wtrLeft');

    return {
      bookId,
      bookURL,
      title,
      author,
      cover,
      status: SHELF_STATUS.find(([cls]) => widget?.classList.contains(cls))?.[1] ?? null,
      myRating: Number(row.querySelector('.stars')?.getAttribute('data-rating')) || 0,
      bookRating: ratingText.match(/\d(\.\d+)?(?=\s+—)/)?.[0] || null,
    };
  }).filter((x): x is Candidate => x !== null);

export const shelfPageURL = (shelf: string, page: number) => `https://www.goodreads.com/shelf/show/${shelf}?page=${page}`;

/**
 * Key prefixes of the caches under the viewer: shelf pages carry their shelves and stars, and
 * the rest is built from those pages, so syncViewerShelving edits all four when they change.
 */
export const viewerKey = {
  shelfPage: (viewerScope: string) => `gr_shelf_page_v1_${viewerScope}_`,
  shelfScore: (viewerScope: string) => `gr_shelf_score_v2_${viewerScope}_`,
  picks: (viewerScope: string) => `gr_picks_v6_${viewerScope}_`,
  picksView: (viewerScope: string) => `gr_picks_view8_${viewerScope}_`,
};

// One fetch per shelf page per visit, however many steps want it: scoring a shelf reads
// its first page and scanning it starts there. The pages are the viewer's (their stars
// and shelves are on the rows), so they cache under the viewer, for a week.
export const shelfPages = new Map<string, Promise<Candidate[]>>();

// Where a row's shelf and stars come from when its page was read signed out, as the MCP
// server reads them: the viewer's library as the extension last synced it. Unset, the
// rows keep what the signed-in page showed.
let viewerShelvingOf: ((row: Candidate) => ViewerShelving) | null = null;

export const useViewerShelving = (of: typeof viewerShelvingOf) => {
  viewerShelvingOf = of;
};

export const getShelfPage = (shelf: string, page: number, viewerScope: string): Promise<Candidate[]> => {
  const cacheKey = `${viewerKey.shelfPage(viewerScope)}${shelf}_${page}`;
  let pending = shelfPages.get(cacheKey);

  if (!pending) {
    pending = (async () => {
      // SAFETY: this key only holds the parsed rows stored just below (syncViewerShelving
      // edits them in place), or null when absent or expired.
      const cached = (await cacheGet(cacheKey, CONFIG.SHELF_PAGE_CACHE_MS)) as Candidate[] | null;

      if (cached) return cached;
      const rows = parseShelfPage(await fetchDoc(shelfPageURL(shelf, page)));
      cacheSet(cacheKey, rows);

      return rows;
    })();
    shelfPages.set(cacheKey, pending);
    // A failed fetch shouldn't pin its failure for the rest of the visit.
    pending.catch(() => shelfPages.delete(cacheKey));
  }

  const of = viewerShelvingOf;

  return of ? pending.then((rows) => rows.map((row) => ({ ...row, ...of(row) }))) : pending;
};

/** Starts the pages a shelf's scan reads first (see findSimilarPicks), for getShelfPage to hand it. */
export const prefetchScan = (shelf: string, viewerScope: string) => {
  for (let page = 1; page <= CONFIG.PAGE_BATCH; page++) getShelfPage(shelf, page, viewerScope);
};

/** How the viewer holds a shelf: their 4–5★ books on its first page, less their 1–2★ ones. */
export const shelfScore = (firstPage: Candidate[]) =>
  firstPage.filter(r => r.myRating >= 4).length - firstPage.filter(r => r.myRating >= 1 && r.myRating <= 2).length;

export const getShelfScore = async (shelf: string, viewerScope: string): Promise<number> => {
  const cacheKey = `${viewerKey.shelfScore(viewerScope)}${shelf}`;

  const cached = await cacheGet(
    cacheKey,
    (score) => shelfScoreCacheTtl(score, CONFIG.IGNORED_SHELF_THRESHOLD),
  );

  if (cached !== null) return cached;
  const score = shelfScore(await getShelfPage(shelf, 1, viewerScope));
  cacheSet(cacheKey, score);

  return score;
};

/**
 * The first shelf the viewer doesn't hold against the book. A round of them is scored at
 * once, but each is answered in order, so the highest-ranked one that passes wins: it returns
 * the moment its own score lands while the runners-up finish warming their caches behind it.
 */
export const pickShelf = async (shelves: string[], viewerScope: string): Promise<string | null> => {
  // The first is nearly always the pick, so the pages its scan starts on load alongside its probe.
  if (shelves.length) prefetchScan(shelves[0], viewerScope);

  for (let i = 0; i < shelves.length; i += CONFIG.SHELF_PROBE_BATCH) {
    const batch = shelves.slice(i, i + CONFIG.SHELF_PROBE_BATCH);

    const probes = batch.map((shelf) => getShelfScore(shelf, viewerScope).catch((e: any) => {
      debug(`shelf ${shelf} failed:`, e.message);

      return null;
    }));

    for (let j = 0; j < batch.length; j++) {
      const score = await probes[j];

      if (score !== null && score >= CONFIG.IGNORED_SHELF_THRESHOLD) return batch[j];
    }
  }

  return null;
};

// =============================================================================
// Best-book search
// =============================================================================

export type ScoredCandidate = Candidate & BookStats;

/** `permanent`: the page can't be scored at all (see DeadBookError) — a known gap, not a retry. */
export type FailedCandidate = Candidate & { failed: true; permanent: boolean };

export type SimilarResult = {
  /** The average a shelf row needed to be fetched at all. */
  avgGate: number;
  qualifying: ScoredCandidate[];
  allScored: Array<ScoredCandidate | FailedCandidate>;
  totalEligible: number;
  pagesSearched: number;
  foundOnPage: number;
};

/**
 * A candidate whose book page failed is a gap, not a loser: a result with gaps is
 * still shown, but never cached, so the next visit retries instead of trusting it.
 * A page that can't be scored for good is as complete as the scan will ever get.
 */
export const isComplete = (result: SimilarResult) => !result.allScored.some(b => 'failed' in b && !b.permanent);

/**
 * What a shelf candidate must be able to reach to be worth its recency fetch: the
 * reference's recent-adjusted score, the verdict rankPicks will apply. When the
 * reference's own recency is unknown there is no verdict to bound, so fall back
 * to its all-time Score to keep the list to books that at least match it.
 */
export const pickBar = (threshold: number | null, refScore: number) => threshold ?? refScore;

export const findSimilarPicks = async (params: {
  originalBookURL: string;
  /** Shared by every edition — a shelf can list the book under another edition's id. */
  refWorkId: string;
  shelf: string;
  viewerScope: string;
  /** The reference's recent-adjusted score, or null when its recency is unknown — see pickBar. */
  threshold: number | null;
  refScore: number;
  refAvgRating: string;
  refRatingsCount: number;
}): Promise<SimilarResult> => {
  const { originalBookURL, refWorkId, shelf, viewerScope, threshold, refScore, refAvgRating, refRatingsCount } = params;
  const bar = pickBar(threshold, refScore);
  const originalId = getBookIdFromURL(originalBookURL);
  // v4: v3 could list the book's own other edition and keep scans cut short by failures.
  // v5: v4 offered books marked Read without stars, and its rows carried no shelf status.
  // v6: v5 gated rows on the book's raw average, so a new book's few fan ratings shut the shelf.
  // A scan bounded by the all-time Score is narrower than one bounded by the threshold,
  // so it keeps its own entry — one throttled reviews call can't stand in for a week.
  const cacheKey = `${viewerKey.picks(viewerScope)}${originalId}_${shelf}${threshold === null ? '_alltime' : ''}`;
  // SAFETY: this key only holds a SimilarResult stored below (the version in its prefix
  // retires older shapes), or null when absent or expired.
  const cached = (await cacheGet(cacheKey, CONFIG.PICKS_CACHE_MS)) as SimilarResult | null;

  if (cached) return cached;
  const refAvg = parseFloat(refAvgRating);
  /** Settled by the first batch of shelf pages, whose own average is the prior the book's is shrunk toward. */
  let avgGate = Infinity;

  const allScored: Array<ScoredCandidate | FailedCandidate> = [];
  let totalEligible = 0;
  let pagesSearched = 0;
  let foundOnPage = 0;
  const listed = new Set<string>();

  for (let start = 1; start <= CONFIG.MAX_PAGES; start += CONFIG.PAGE_BATCH) {
    const end = Math.min(start + CONFIG.PAGE_BATCH - 1, CONFIG.MAX_PAGES);
    debug(`Scanning shelf "${shelf}" pages ${start}-${end}`);

    // A page that fails to load fails the search: it isn't the end of the shelf (that's
    // a 200 with no rows), and a scan that skipped it can't claim nothing beats the book.
    const pageResults = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, i) => {
        const pageNum = start + i;

        return getShelfPage(shelf, pageNum, viewerScope).then(rows => ({ pageNum, rows }));
      })
    );

    pagesSearched = end;

    // Signed out, as the MCP server reads it, Goodreads serves the shelf's first page whatever
    // page is asked for: a page with no book not already listed is the end of what can be seen.
    const rowsWithPage = pageResults.flatMap(({ pageNum, rows }) => rows.map(c => ({ ...c, pageNum })))
      .filter((c) => !listed.has(c.bookId) && Boolean(listed.add(c.bookId)));

    if (!rowsWithPage.length) break;

    if (start === 1) {
      avgGate = shrunkAverage(refAvg, refRatingsCount, meanRating(rowsWithPage), CONFIG.AVG_PRIOR_WEIGHT) - CONFIG.AVG_RATING_TOLERANCE;
    }

    const eligible = rowsWithPage.filter((c) => c.bookId !== originalId && isEligible(c, avgGate));
    totalEligible += eligible.length;

    const scored = await Promise.all(eligible.map(async (c): Promise<ScoredCandidate | FailedCandidate> => {
      try {
        const stats = await getBookStatsFromURL(c.bookURL);

        // A book that will qualify — not another edition of this one, and able to reach
        // the bar — has its recent % started now rather than after the batch's slowest page.
        if (stats.workId !== refWorkId && couldReach(bar, stats.score)) fetchRecentStats(stats.workId).catch(() => {});

        return { ...c, ...stats };
      } catch (e) {
        return { ...c, failed: true as const, permanent: e instanceof DeadBookError };
      }
    }));

    // Another edition of this very book has its own id but the same work, and so the
    // same stats: it's the reference — never its own pick, and where the book sits.
    const refIds = new Set([originalId, ...scored.filter(b => !('failed' in b) && b.workId === refWorkId).map(b => b.bookId)]);
    const refRow = rowsWithPage.find(r => refIds.has(r.bookId));

    if (refRow && !foundOnPage) foundOnPage = refRow.pageNum;
    const candidates = scored.filter(b => !refIds.has(b.bookId));
    allScored.push(...candidates);

    const qualifying = candidates
      .filter((b): b is ScoredCandidate => !('failed' in b))
      .filter(b => couldReach(bar, b.score))
      .sort((a, b) => b.score - a.score);

    if (qualifying.length) {
      const result: SimilarResult = { avgGate, qualifying, allScored, totalEligible, pagesSearched, foundOnPage };

      if (isComplete(result)) cacheSet(cacheKey, result);

      return result;
    }

    // later pages sorted lower by popularity — unlikely to beat reference
    if (refRow) break;
  }

  const result: SimilarResult = { avgGate, qualifying: [], allScored, totalEligible, pagesSearched, foundOnPage };

  if (isComplete(result)) cacheSet(cacheKey, result);

  return result;
};

// =============================================================================
// The viewer's library, for the MCP server
// =============================================================================

// The server reads Goodreads signed out (its shelf pages show no viewer), and Goodreads walls
// scripted reads of a user's own lists; so the extension, signed in on a book page, sends the
// viewer's whole library (My Books) once a day and after a change, and the server overlays
// it on the shelf rows its picks scan.

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** A book's title before its subtitle and series, and its author's names in any order ("Simpson, Kyle" or "Kyle Simpson"). */
export const libraryKey = (title: string, author: string) =>
  `${words(title.replace(/\(.*?\)/g, '').split(':')[0]).join(' ')}|${words(author).sort().join(' ')}`;

const SHELF_SLUGS = new Map<string, ShelfStatus>([['read', 'read'], ['to-read', 'to-read'], ['currently-reading', 'reading'], ['did-not-finish', 'dnf']]);

/**
 * One page of My Books (/review/list/<user>?shelf=#ALL#): each book with the viewer's shelf and
 * stars. Throws on any other page (Goodreads' bot check answers 202 with an empty one), which
 * would otherwise read as an empty library.
 */
export const parseLibraryPage = (doc: Document): GrLibrary['books'] => {
  if (!doc.getElementById('booksBody')) throw new Error('not a My Books page');

  return Array.from(doc.querySelectorAll('tr.review')).flatMap((row) => {
    const link = row.querySelector('td.field.title a[href*="/book/show/"]');
    const id = getBookIdFromURL(link?.getAttribute('href') ?? '');

    if (!link || !id) return [];
    const shelves = Array.from(row.querySelectorAll('td.field.shelves a.shelfLink'), (a) => a.textContent?.trim() ?? '');

    return [{
      id,
      key: libraryKey(link.getAttribute('title') || link.textContent || '', row.querySelector('td.field.author a')?.textContent ?? ''),
      status: shelves.map((s) => SHELF_SLUGS.get(s)).find(Boolean) ?? 'other',
      myRating: Number(row.querySelector('td.field.rating .stars')?.getAttribute('data-rating')) || 0,
    }];
  });
};

/** A shelf row's shelf and stars from the library: its edition, else another edition of it, else none. */
export const libraryShelving = (books: GrLibrary['books']) => {
  const byId = new Map(books.map((b) => [b.id, b]));
  const byKey = new Map(books.map((b) => [b.key, b]));

  return (row: Candidate): ViewerShelving => {
    const book = byId.get(row.bookId) ?? byKey.get(libraryKey(row.title, row.author));

    return { status: book?.status ?? null, myRating: book?.myRating ?? 0 };
  };
};
