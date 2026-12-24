// What a Letterboxd film page's script reads off the site and makes of it, read alike
// by the content script (sites/letterboxd.ts) and the MCP server's reader (mcp/sites/media.ts).
import { netScore } from '@truescore/gmaps-shared';
import { rankPicks } from './better-picks';
import { cacheGet, cacheSet } from './cache';
import { fetchImdbHistograms } from './imdb';
import { adjust, ratioFromTally, TEN_POINT } from './recency';
import { createThrottledFetcher } from './throttled-fetch';

/** Extracts runtime in minutes from a document */
export function extractRuntime(doc: Document) {
  const footer = doc.querySelector('p.text-footer');

  if (!footer) return null;
  const match = footer.textContent!.match(/(\d+)\s*mins?/);

  return match ? parseInt(match[1], 10) : null;
}

/** Extracts release year from a document */
export function extractYear(doc: Document) {
  const yearLink = doc.querySelector('.releasedate a');

  return yearLink ? yearLink.textContent!.trim() : null;
}

/** Extracts film slug from URL */
export function extractSlugFromUrl(url: string) {
  const match = url.match(/\/film\/([^/]+)/);

  return match ? match[1] : null;
}

/** Parses 10 rating-bucket counts from .barcolumn bars (title= before tooltip init, data-original-title= after) */
export function parseRatings(root: Document | Element): number[] {
  const barcolumns = root.querySelectorAll('.barcolumn[title], .barcolumn[data-original-title]');

  return Array.from(barcolumns).map((el) => {
    const attr = el.getAttribute('title') || el.getAttribute('data-original-title') || '';
    const match = attr.match(/([\d,]+)/);

    return match ? parseInt(match[1].replace(/,/g, ''), 10) : 0;
  });
}

/**
 * A running tally of recent ratings on Letterboxd's 10-point half-star scale.
 * `ratio` is the shared −1..1 unit from shared/recency; null means we have no
 * evidence, which is not the same as "hated" and must never become a 0.
 */
export type RecentTally = { total: number; net: number; ratio: number | null };

export const emptyTally = (): RecentTally => ({ total: 0, net: 0, ratio: null });

/** An IMDb histogram (1★ … 10★) as the half of the combined score it adds: 9–10★ minus 1–2★, over every rating. */
export const imdbHalf = (counts: number[]) => ({
  imdbScore: counts[8] + counts[9] - counts[0] - counts[1],
  imdbTotal: counts.reduce((a, b) => a + b, 0),
});

/**
 * Calculates combined score from Letterboxd and IMDB ratings
 */
export function calculateCombinedScore(lbRatings: number[], imdbScore = 0, imdbTotal = 0) {
  if (!lbRatings?.length) return { score: 0, ratio: 0 };

  const lbAbsolute = lbRatings[9] + lbRatings[8] - lbRatings[0] - lbRatings[1];
  const lbTotal = lbRatings.reduce((a, b) => a + b, 0);

  const totalScore = lbAbsolute + imdbScore;
  const totalRatings = lbTotal + imdbTotal;
  const ratio = totalRatings > 0 ? totalScore / totalRatings : 0;

  return { score: netScore(totalScore, totalRatings), ratio };
}

/** A rating label on the 10-point half-star scale ("★★★½" → 7); 0 when there is none */
export const ratingValue = (label: string) => (label.match(/★/g) || []).length * 2 + (label.includes('½') ? 1 : 0);

/**
 * Tallies ratings from review page for recent reviews calculation. Scoped to
 * review entries: every page also inlines an icon sprite with one `svg.-rating`
 * per star value, which would add 10 phantom ratings per page — even past the
 * last page of reviews.
 */
export function tallyRatings(doc: Document, tally: RecentTally) {
  doc.querySelectorAll('.production-viewing svg.-rating[aria-label]').forEach((svg) => {
    const value = ratingValue(svg.getAttribute('aria-label')!);

    if (value <= 0) return;
    tally.total += 1;

    if (value >= TEN_POINT.positive) tally.net += 1;
    else if (value <= TEN_POINT.negative) tally.net -= 1;
  });

  return tally;
}

export type LbxReview = { text: string; rating: number; date: string };

/**
 * The reviews with prose (skipping rating-only entries) on recent-review pages' HTML,
 * each with its own rating, for the summary and the review search. `fetchText` reads
 * a cut review's full text.
 */
export async function readRecentReviews(pages: string[], fetchText: (url: string) => Promise<string>): Promise<LbxReview[]> {
  const parser = new DOMParser();

  // The list cuts a review past ~450 characters at "…" (the page's own script adds
  // its "more"); its full text is at the body's data-full-text-url, fetched only
  // for the ones cut.
  const fullText = async (body: HTMLElement | null): Promise<string> => {
    const url = body?.textContent?.trim().endsWith('…') ? body.dataset.fullTextUrl : undefined;
    const html = url ? await fetchText(url).catch(() => '') : '';

    return (html ? parser.parseFromString(html, 'text/html').body : body)?.textContent?.trim().replace(/\s+/g, ' ') ?? '';
  };

  const entries = pages.flatMap((html) => [...parser.parseFromString(html, 'text/html').querySelectorAll('.production-viewing')]);

  const read = await Promise.all(entries.map(async (entry) => ({
    text: await fullText(entry.querySelector<HTMLElement>('.js-review-body')),
    rating: ratingValue(entry.querySelector('svg.-rating[aria-label]')?.getAttribute('aria-label') ?? ''),
    date: entry.querySelector('time[datetime]')?.getAttribute('datetime') ?? '',
  })));

  const seen = new Set<string>();

  return read.filter(({ text }) => text.length >= 20 && !seen.has(text) && seen.add(text));
}

// --- Similar Picks -----------------------------------------------------------
// The crawl behind a film page's Similar Picks: the film's most popular list, its
// films' scores, and each candidate's newest ratings, as far as its verdict needs.

export const LBX_CONFIG = {
  CACHE_EXPIRY_MS: 7 * 24 * 60 * 60 * 1000, // 1 week
  RECENT_RATINGS_CACHE_MS: 12 * 60 * 60 * 1000, // 12 hours
  SIMILAR_PICKS_CACHE_MS: 7 * 24 * 60 * 60 * 1000, // 1 week
  RUNTIME_TOLERANCE: 30, // minutes a pick may run longer than this film; flat, since what it costs is the viewer's evening
  MAX_SIMILAR_PAGES: 3,
  RECENT_RATING_PAGES: 15, // reviews/by/added pages tallied for the recent %
  RECENT_REVIEW_PAGES: 8, // reviews/by/added pages scanned for AI summary text
  RECENT_MARGIN: 5, // points a better pick's recent % may trail this film's and still be highlighted (~180 ratings are that noisy)
  MAX_CONCURRENCY: 10,
  IMDB_BATCH: 100, // titles per background IMDb query
  DEBUG: false,
};

const CONFIG = LBX_CONFIG;

/** Debug logger - only logs when CONFIG.DEBUG is true */
export const debug = (...args: any[]) => CONFIG.DEBUG && console.log('[LBX]', ...args);

/** A film page's TMDB id, when it is a movie (a show's id would collide with a movie's) */
export const tmdbOf = (doc: Document) =>
  doc.body?.dataset.tmdbType === 'movie' ? Number(doc.body.dataset.tmdbId) || undefined : undefined;

// adjusted: the score on the newest reviews (shared/recency's adjust), over recentTotal of them.
export type SharedFilm = { h?: number[]; score?: number; ratio?: number; adjusted?: number; recentTotal?: number; tmdb?: number };


export /** A cached film's TrueScore to share, adjusted by its cached recent tally if any; none for an unscored placeholder. */
const scoreOf = (cached: any, recent?: RecentTally) => (cached?.scored
  ? { score: cached.score, ratio: cached.ratio, ...(recent && { adjusted: adjust(cached.score, recent.ratio!), recentTotal: recent.total }) }
  : {});

// What the crawl hands back to its host: the content script shares films and lists
// with the owner's IPTV app and asks its background for IMDb's histograms; elsewhere
// IMDb is asked directly and nothing is shared.
export const lbxHooks = {
  shareFilm: (_slug: string, _film: SharedFilm): void => {},
  shareList: (_link: string, _name: string, _slugs: string[], _likes?: number): void => {},
  imdbHistograms: (ids: string[]): Promise<Record<string, number[]> | null> => fetchImdbHistograms(ids),
};

/** A list summary's like count, from its link to the list's likes ("54K", "1.2M", "312"); undefined when it has none. */
export function listLikes(summary: Element): number | undefined {
  const label = summary.querySelector('a[href$="/likes/"]')?.textContent?.trim().replace(/,/g, '').match(/^([\d.]+)\s*([KkMm]?)/);

  if (!label) return undefined;
  const n = Number(label[1]) * ({ k: 1e3, m: 1e6 }[label[2].toLowerCase()] ?? 1);

  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/** A candidate's recent run: the bound its verdict rests on, and the ratings actually tallied. */
export type CandidateRecent = { ratio: number | null; tally: RecentTally };

// Per-film accumulators: one entry per candidate film during similar-picks.
// v3: v2 scores lost their sign (see netScore), so hated films read positive.
// v4: v3 placeholders lacked ratings, so a later runtime match was scored — and cached — as 0.
// v5: v4 cached a Letterboxd-only score whenever the IMDb fetch failed (see fetchImdbRatings).
// v6: keeps the rating histogram, so a cached film is still shared with the IPTV app.
export const getCachedFilmData = (slug: string) => cacheGet(`lbx_film_v6_${slug}`, CONFIG.CACHE_EXPIRY_MS);
export const setCachedFilmData = (slug: string, data: any) => cacheSet(`lbx_film_v6_${slug}`, data);

// v3: v2 tallies counted the review pages' icon sprite as ratings (see tallyRatings).
export const getCachedRecentRatings = (slug: string): Promise<RecentTally | null> => cacheGet(`lbx_recent_v3_${slug}`, CONFIG.RECENT_RATINGS_CACHE_MS);
export const setCachedRecentRatings = (slug: string, data: RecentTally) => cacheSet(`lbx_recent_v3_${slug}`, data);

// A tally abandoned early by getCandidateRecentRatings — kept apart from the full
// one so the film's own page never mistakes a ceiling for its real recent %.
export const getCachedRecentPartial = (slug: string): Promise<(RecentTally & { room: number }) | null> => cacheGet(`lbx_recent_part_v3_${slug}`, CONFIG.RECENT_RATINGS_CACHE_MS);
export const setCachedRecentPartial = (slug: string, data: RecentTally & { room: number }) => cacheSet(`lbx_recent_part_v3_${slug}`, data);

// v3: holds every scored runtime match; the comparison against the current film
// happens at display time, so the cache no longer bakes in a threshold.
// v4: candidate scores keep their sign. v5: drops candidates v4 scored as 0 from placeholders.
// v6: candidates carry their uid for the watched re-check; v5's re-check read only list
// page 1, so it dropped — and saved without — every candidate found on a later page.
// v7: recomputed once so its films' histograms reach the IPTV app (v6 picks were cached before sharing existed).
// v8: keeps the list's films and likes, so a cached film shares its list with the IPTV app too.
// v9: keeps the list's uids, so a cached film's list still shows the user's average rating of it.
// v10: recomputed for the longer runtime tolerance.
export const getCachedSimilarPicks = (slug: string) => cacheGet(`lbx_similar_v10_${slug}`, CONFIG.SIMILAR_PICKS_CACHE_MS);
export const setCachedSimilarPicks = (slug: string, data: any) => cacheSet(`lbx_similar_v10_${slug}`, data);

/**
 * Fetch with exponential backoff retry
 */
export async function fetchWithRetry(url: string, options: RequestInit = {}, maxRetries = 5, retryDelay = 500): Promise<Response> {
  const retryable = new Set([429, 502, 503, 504]);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, options);

      if (response.ok) return response;

      if (retryable.has(response.status) && attempt < maxRetries) {
        const retryAfter = response.headers.get('Retry-After');
        const wait = retryAfter ? parseInt(retryAfter, 10) * 1000 : retryDelay * 2 ** (attempt - 1);
        debug(`${response.status} on ${url}, retry #${attempt} in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }

      throw new Error(`HTTP ${response.status}`);
    } catch (error: any) {
      if (attempt < maxRetries && (error.message?.startsWith('HTTP') === false)) {
        debug(`Network error on ${url}, retry #${attempt}`);
        await new Promise((r) => setTimeout(r, retryDelay * 2 ** (attempt - 1)));
        continue;
      }

      throw error;
    }
  }

  throw new Error(`Failed after ${maxRetries} retries`);
}

export const throttledFetch = createThrottledFetcher(CONFIG.MAX_CONCURRENCY, fetchWithRetry);
// IMDb's calls don't use it: they go to the background (see fetchImdbRatings), whose
// own queue keeps the current film's from waiting behind Letterboxd's.

/**
 * IMDb rating data for each of `imdbLinks`, in order. Null where the fetch failed,
 * which is not the same as a film without IMDb ratings: a score built without them
 * sits on another scale than every score that has them.
 */
export async function fetchImdbRatings(imdbLinks: (string | null)[]): Promise<({ imdbScore: number; imdbTotal: number } | null)[]> {
  const ids = imdbLinks.map((link) => link?.match(/\/title\/(tt\d+)/)?.[1]);
  const asked = [...new Set(ids.filter((id): id is string => !!id))];

  // Fetched by the background (see imdbHistograms there): IMDb walls off pages
  // fetched through a proxy, and this is a cross-origin call a content script can't
  // make. One query answers a whole list of titles, so a list's films go a hundred
  // to a message rather than one each.
  const answers: (Record<string, number[]> | null)[] = await Promise.all(
    Array.from({ length: Math.ceil(asked.length / CONFIG.IMDB_BATCH) }, (_, i) =>
      lbxHooks.imdbHistograms(asked.slice(i * CONFIG.IMDB_BATCH, (i + 1) * CONFIG.IMDB_BATCH))
        .catch(() => null)),
  );

  const histograms: Record<string, number[]> = Object.assign({}, ...answers);

  return ids.map((id) => {
    if (!id) return { imdbScore: 0, imdbTotal: 0 };
    const counts = histograms[id];

    if (!counts) {
      debug(`IMDb histogram unavailable for ${id}`);

      return null;
    }

    return imdbHalf(counts);
  });
}

/**
 * Fetches letterboxd page + stats histogram in parallel
 */
export async function getFilmBasicData(slug: string) {
  const filmUrl = `/film/${slug}/`;
  const statsUrl = `/csi/film/${slug}/rating-histogram/`;

  // The film page never carries the histogram — it arrives by CSI — so a failed
  // histogram fetch is a failed film (unknown), never a film with no ratings (0).
  const [pageResponse, statsResponse] = await Promise.all([
    throttledFetch(filmUrl),
    throttledFetch(statsUrl, { credentials: 'include', headers: { 'Referer': filmUrl } }),
  ]);

  const html = await pageResponse.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const runtime = extractRuntime(doc);
  const year = extractYear(doc);
  const filmName = doc.querySelector('h1.headline-1')?.textContent?.trim() || slug;
  const imdbLink = doc.querySelector('a[href*="imdb.com/title"]')?.getAttribute('href') || null;

  const statsHtml = await statsResponse.text();
  const ratings = parseRatings(new DOMParser().parseFromString(statsHtml, 'text/html'));
  const parseEmpty = ratings.length === 0 && statsHtml.length > 500;
  const tmdb = tmdbOf(doc);
  lbxHooks.shareFilm(slug, { h: ratings, tmdb });

  debug(`${slug}: runtime=${runtime}, year=${year}, ratings=${ratings.join(',') || 'none'}`);

  return { runtime, year, filmName, imdbLink, ratings, parseEmpty, tmdb };
}

/**
 * Recent ratings for a similar-pick candidate, fetched a page at a time and
 * stopped as soon as the unfetched pages can no longer change what its row says:
 * hopeless once even a perfect run of 5★s couldn't lift `score` × recent % to
 * `threshold`, assured once even a run of ½★s couldn't drop it below — and, for a
 * pick, which shows its recent % and is marked against `bar`, once the tally is
 * also two standard errors clear of that bar. Verdicts match a full fetch exactly,
 * so every candidate can be checked — that is what keeps a long list affordable.
 * The bounds are the verdict's alone; the row shows the tally that came back.
 * Only complete tallies enter the shared recent cache; a stopped one is kept apart
 * so a revisit can re-check it without refetching.
 */
export async function getCandidateRecentRatings(slug: string, score: number, threshold: number | null, bar: number, priority: number): Promise<CandidateRecent> {
  const [full, partial] = await Promise.all([getCachedRecentRatings(slug), getCachedRecentPartial(slug)]);

  if (full) return { ratio: full.ratio, tally: full };

  // Far enough from the bar that the pages left can only move the tally within the
  // noise CONFIG.RECENT_MARGIN already allows for — taking the widest spread a ±1
  // tally can have (variance ≤ 1 − p²), so this never claims more than it knows.
  const clearOfBar = ({ ratio, total }: RecentTally) =>
    ratio != null && Math.abs(ratio - bar) > 2 * Math.sqrt((1 - ratio * ratio) / total);

  // `room` = the most ratings the unfetched pages could still add. With no
  // threshold there is nothing to settle, so every page is fetched.
  const settle = (tally: RecentTally, room: number): CandidateRecent | null => {
    if (threshold == null) return null;
    const ceiling = ratioFromTally(tally.net + room, tally.total + room);
    const best = adjust(score, ceiling);

    // A film that can't reach the threshold shows no recent % at all, so it needs no sample.
    if (best != null && best < threshold) return { ratio: ceiling, tally };
    const floor = ratioFromTally(tally.net - room, tally.total + room);
    const worst = adjust(score, floor);

    return worst != null && worst >= threshold && clearOfBar(tally) ? { ratio: floor, tally } : null;
  };

  const known = partial && settle(partial, partial.room);

  if (known) return known;

  const parser = new DOMParser();
  const tally = emptyTally();
  let perPage = 0;

  for (let page = 1; page <= CONFIG.RECENT_RATING_PAGES; page++) {
    const doc = parser.parseFromString(await fetchReviewPageText(slug, page, priority), 'text/html');
    tallyRatings(doc, tally);
    tally.ratio = ratioFromTally(tally.net, tally.total); // kept current: the bar check and the row both read it
    const entries = doc.querySelectorAll('.js-review-body').length;

    if (page === 1) perPage = entries;

    if (!perPage) continue; // unrecognised markup: no bound, fetch every page as before

    if (entries < perPage) break; // a short page is the last one, so the tally is already exact
    const room = perPage * (CONFIG.RECENT_RATING_PAGES - page);
    const verdict = room && settle(tally, room);

    if (verdict) {
      setCachedRecentPartial(slug, { ...tally, room });

      return verdict;
    }
  }

  if (tally.ratio !== null) setCachedRecentRatings(slug, tally);

  return { ratio: tally.ratio, tally };
}

/** Fetches one recent-reviews page (reviews/by/added) as HTML */
export const fetchReviewPageText = (slug: string, page: number, priority?: number) =>
  throttledFetch(`/film/${slug}/reviews/by/added/page/${page}/`, { credentials: 'include' }, priority).then((r) => r.text());

/** The tally of recent-review pages' HTML (a failed page as ''), with its ratio. */
export function tallyPages(pages: string[]) {
  const tally = emptyTally();
  const parser = new DOMParser();

  pages.forEach((html) => tallyRatings(parser.parseFromString(html, 'text/html'), tally));

  tally.ratio = ratioFromTally(tally.net, tally.total);

  return tally;
}

// What a pick's recent % has to clear to count as holding up against this film's
// (`ratio`): its own, less the margin a few hundred ratings can't resolve anyway.
export const recentBar = (ratio: number) => ratio - CONFIG.RECENT_MARGIN / 100;

/**
 * One candidate's verdict against the current film, once its newest ratings are in
 * as far as the verdict needs (see getCandidateRecentRatings); `priority` orders its
 * fetches among the others'.
 */
export async function judgePick<T extends { slug: string; score: number; fetchFailed?: boolean }>(film: T, current: { score: number; ratio: number | null }, threshold: number | null, bar: number, priority: number) {
  const recent = film.fetchFailed
    ? null
    : await getCandidateRecentRatings(film.slug, film.score, threshold, bar, priority).catch(() => null);

  // One verdict, shared with Goodreads (shared/better-picks.ts). A film with no
  // tally at all — unscored, or its fetch out of retries — was never measured, so
  // it keeps the benefit of the doubt instead of counting as one that didn't reach.
  const [pick] = rankPicks(
    { score: current.score, ratio: current.ratio },
    [{ key: film.slug, item: film, score: film.score, ratio: recent?.ratio ?? null, unresolved: !recent }],
  ).ranked;

  // Shown and sorted on what the reviews fetched actually ran at. The bound the
  // verdict rests on assumes every unfetched page hates the film, so it ordered the
  // list by how early each check stopped rather than by how good the pick is — and
  // it never crosses the threshold, so this can't disagree with the verdict.
  const observed = recent?.tally.ratio ?? null;
  const adjusted = observed == null ? pick.adjusted : adjust(film.score, observed);

  if (observed != null) lbxHooks.shareFilm(film.slug, { adjusted: adjusted!, recentTotal: recent!.tally.total });

  return { pick, recent, observed, adjusted };
}

/**
 * Which of `uids` the user has watched, and their rating (out of 10) of those
 * they rated, asked in batches of a list page's 100 posters — the call
 * Letterboxd's own posters make — all at once. Empty when logged out or on
 * failure, so nothing is hidden.
 */
export async function fetchWatched(uids: (string | null | undefined)[]) {
  const ids = uids.filter((uid): uid is string => !!uid);
  const watched = new Set<string>();
  const ratings = new Map<string, number>();
  const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, b) => b * 100);
  await Promise.all(batches.map(async (i) => {
    try {
      const res = await fetch('/ajax/letterboxd-metadata/', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(ids.slice(i, i + 100).map((uid) => ['productions', uid])),
      });

      const meta = await res.json();

      for (const uid of meta.watched ?? []) watched.add(uid);

      for (const { uid, rating } of meta.ratings ?? []) ratings.set(uid, rating);
    } catch (e: any) {
      debug('Failed to fetch metadata:', e.message);
    }
  }));

  return { watched, ratings };
}

/**
 * Finds candidate films from the most popular list containing this film: shorter, or
 * up to RUNTIME_TOLERANCE longer, each with its combined score. Comparing them against the
 * current film is the display layer's job.
 */
export async function findSimilarPicks(currentSlug: string, currentRuntime: number, progress: (step: number, detail?: string) => void, seen: Set<string>) {
  // Earlier versions hid watched films through a filmFilter cookie on .letterboxd.com:
  // a second cookie beside the user's own (host-only) one, shadowing it site-wide.
  document.cookie = 'filmFilter=; path=/; domain=.letterboxd.com; max-age=0';

  // Films the user has seen stay out of the picks — unless they've seen this one
  // too, when only those they rated below it do — asked per film rather than
  // through that cookie, the user's own setting.
  const productionUid = document.querySelector('#backdrop[data-production-uid]')?.getAttribute('data-production-uid');

  // The same ask also gives the user's average rating, in stars, of the list's films they've rated.
  const unseen = async <T extends { uid?: string }>(films: T[], listUids: (string | undefined)[] = films.map((f) => f.uid)) => {
    const { watched, ratings } = await fetchWatched([productionUid, ...listUids]);

    for (const uid of watched) seen.add(uid);

    const rated = listUids.flatMap((uid) => ratings.get(uid ?? '') ?? []);
    const listRating = rated.length ? { stars: rated.reduce((a, b) => a + b, 0) / rated.length / 2, count: rated.length } : null;

    if (!productionUid || !watched.has(productionUid)) return { films: films.filter((f) => !watched.has(f.uid ?? '')), listRating };
    const bar = ratings.get(productionUid) ?? 0; // unrated: nothing to fall below

    return { films: films.filter((f) => (ratings.get(f.uid ?? '') ?? bar) >= bar), listRating };
  };

  try {
    const cached = await getCachedSimilarPicks(currentSlug);

    // Checked by uid, so a film watched since drops out whichever list page it came from.
    if (cached) {
      if (cached.listLink && cached.listSlugs) lbxHooks.shareList(cached.listLink, cached.listName, cached.listSlugs, cached.listLikes);

      return { ...cached, ...await unseen(cached.films, cached.listUids) };
    }

    progress(0);
    const listsUrl = `/film/${currentSlug}/lists/by/popular/`;
    const listsResponse = await throttledFetch(listsUrl, { credentials: 'include' });
    const listsDoc = new DOMParser().parseFromString(await listsResponse.text(), 'text/html');

    const firstList = listsDoc.querySelector('article.list-summary');

    if (!firstList) return { films: [], listName: null, listLink: null };

    const listLink = firstList.querySelector('h2.name a')?.getAttribute('href');

    if (!listLink) return { films: [], listName: null, listLink: null };

    const listName = firstList.querySelector('h2.name a')?.textContent?.trim() || 'Unknown List';

    // Paginate until we find the page containing the current film (sorted by rating).
    // Collects all films on the same page or higher — films after it on the same page are included.
    const listBaseUrl = `${listLink}by/rating/`;
    const listed: { slug: string; link: string; uid?: string }[] = [];
    let foundCurrentFilm = false;
    let foundOnPage = 0;
    let pagesSearched = 0;
    let lastPageItemCount = 0;
    const listPages: Promise<string>[] = [];

    const listPage = (page: number) => (listPages[page] ??=
      throttledFetch(page === 1 ? listBaseUrl : `${listBaseUrl}page/${page}/`, { credentials: 'include' }).then((r) => r.text()));

    for (let page = 1; page <= CONFIG.MAX_SIMILAR_PAGES; page++) {
      // Page 1 alone, where the film usually is; once it isn't, every page left loads
      // at once. A page past the one the film turns up on goes unread, failure and all.
      if (page === 2) for (let rest = page; rest <= CONFIG.MAX_SIMILAR_PAGES; rest++) listPage(rest).catch(() => {});
      progress(1, `Loading "${listName}"${page > 1 ? ` (page ${page})` : ''}...`);
      const listDoc = new DOMParser().parseFromString(await listPage(page), 'text/html');

      pagesSearched = page;
      const pageItems = Array.from(listDoc.querySelectorAll('li.posteritem'));
      lastPageItemCount = pageItems.length;

      if (!pageItems.length) break;

      const pageSlugs: { slug: string; link: string; uid?: string }[] = [];

      for (const item of pageItems) {
        const div = item.querySelector('[data-item-slug], [data-item-link], a[href^="/film/"]');

        if (!div) continue;
        const link = div.getAttribute('data-item-link') || div.getAttribute('href') || '';
        const slug = div.getAttribute('data-item-slug') || extractSlugFromUrl(link) || '';

        if (!slug) continue;

        if (slug === currentSlug) { foundCurrentFilm = true; foundOnPage = page; continue; }

        const uid = div.getAttribute('data-postered-identifier')?.match(/"uid":"([^"]+)"/)?.[1];
        pageSlugs.push({ slug, link, uid });
      }

      listed.push(...pageSlugs);
      debug(`Page ${page}: ${pageSlugs.length} films (${pageItems.length} posteritems)${foundCurrentFilm ? ' (current film found)' : ''}`);

      if (pageItems.length > 0 && pageSlugs.length === 0 && !foundCurrentFilm) {
        console.warn(`[LBX] Selector mismatch: ${pageItems.length} posteritems on page ${page} but 0 slugs extracted — Letterboxd markup may have changed`);
      }

      if (foundCurrentFilm) break;
    }

    const listSlugs = [...listed.map((f) => f.slug), ...(foundCurrentFilm ? [currentSlug] : [])];
    const likes = listLikes(firstList);

    lbxHooks.shareList(listLink, listName, listSlugs, likes);

    const { films: allFilmSlugs, listRating } = await unseen(listed);

    if (!allFilmSlugs.length) return { films: [], listName, listLink, listRating, stats: { totalInList: 0, runtimeMatched: 0, scored: 0, currentRuntime, foundOnPage, pagesSearched, lastPageItemCount, allScored: [] } };

    debug(`Total films across pages: ${allFilmSlugs.length}`);
    progress(2, `Fetching ${allFilmSlugs.length} films...`);

    const allBasicData = await Promise.all(
      allFilmSlugs.map(async ({ slug, link, uid }) => {
        try {
          const cached = await getCachedFilmData(slug);

          if (cached) {
            lbxHooks.shareFilm(slug, { h: cached.ratings, tmdb: cached.tmdb, ...scoreOf(cached) });

            return { slug, link, uid, ...cached, fromCache: true };
          }

          const basic = await getFilmBasicData(slug);

          return { slug, link, uid, ...basic, fromCache: false };
        } catch (e: any) {
          debug(`Failed to fetch ${slug}: ${e.message}, keeping as fetchFailed`);

          return { slug, link, uid, runtime: currentRuntime, year: null, filmName: slug, imdbLink: null, ratings: [], fromCache: false, fetchFailed: true };
        }
      })
    );

    allBasicData.forEach((f: any) => {
      if (!f.fromCache && !f.fetchFailed && f.runtime) {
        // Carry what scoring needs, so a later runtime match scores from here — not from nothing.
        setCachedFilmData(f.slug, { score: 0, ratio: 0, scored: false, runtime: f.runtime, year: f.year, filmName: f.filmName, ratings: f.ratings, imdbLink: f.imdbLink, tmdb: f.tmdb });
      }
    });

    // Allow any shorter film + up to TOLERANCE mins longer (no lower bound — a 90m film can beat a 200m one)
    const runtimeMatches = allBasicData.filter(
      (f: any) => f.runtime && f.runtime <= currentRuntime + CONFIG.RUNTIME_TOLERANCE
    );

    debug(`Runtime matches (≤${currentRuntime + CONFIG.RUNTIME_TOLERANCE}m): ${runtimeMatches.length}`);

    if (!runtimeMatches.length) return { films: [], listName, listLink, listRating, stats: { totalInList: allFilmSlugs.length, runtimeMatched: 0, scored: 0, currentRuntime, foundOnPage, pagesSearched, allScored: [] } };

    const uncached = runtimeMatches.filter((f: any) => !f.fromCache).length;
    progress(3, `Scoring ${runtimeMatches.length} matches${uncached ? ` (${uncached} new)` : ''}...`);

    // The IMDb half of every match still unscored, all asked at once (see fetchImdbRatings).
    const imdbRatings = await fetchImdbRatings(runtimeMatches.map((film: any) =>
      (film.fromCache && film.scored !== false) || film.fetchFailed ? null : film.imdbLink));

    const scoredFilms = runtimeMatches.map((film: any, i) => {
      if (film.fromCache && film.scored !== false) return film;

      if (film.fetchFailed) return { ...film, score: 0, ratio: 0 };

      const imdb = imdbRatings[i];

      // Without its IMDb half the score is on another scale: the film goes unscored,
      // and its placeholder stays for the next visit to retry.
      if (!imdb) return { ...film, score: 0, ratio: 0, fetchFailed: true };
      const { score, ratio } = calculateCombinedScore(film.ratings, imdb.imdbScore, imdb.imdbTotal);

      setCachedFilmData(film.slug, { score, ratio, scored: true, runtime: film.runtime, year: film.year, filmName: film.filmName, ratings: film.ratings, tmdb: film.tmdb });
      lbxHooks.shareFilm(film.slug, { score, ratio, tmdb: film.tmdb });

      return { ...film, score, ratio };
    });

    scoredFilms.sort((a: any, b: any) => b.score - a.score);
    const candidates: any[] = [];
    const allScored: any[] = [];
    let freshlyFetched = 0;
    let parseEmptyCount = 0;

    for (const f of scoredFilms) {
      allScored.push({ name: f.filmName, score: f.score, runtime: f.runtime, fetchFailed: f.fetchFailed, parseEmpty: f.parseEmpty });
      candidates.push({ slug: f.slug, uid: f.uid, name: f.filmName, link: f.link, score: f.score, runtime: f.runtime, year: f.year, fetchFailed: f.fetchFailed });

      if (!f.fromCache && !f.fetchFailed) {
        freshlyFetched++;

        if (f.parseEmpty) parseEmptyCount++;
      }
    }

    if (freshlyFetched >= 5 && parseEmptyCount / freshlyFetched >= 0.5) {
      console.warn(`[LBX] Histogram parser returned empty for ${parseEmptyCount}/${freshlyFetched} freshly-fetched films — Letterboxd CSI markup may have changed. Inspect /csi/film/<slug>/rating-histogram/ and update parseRatings().`);
    }

    const stats = { totalInList: allFilmSlugs.length, runtimeMatched: runtimeMatches.length, scored: scoredFilms.length, currentRuntime, foundOnPage, pagesSearched, allScored, parseEmptyCount, freshlyFetched };

    debug(`Candidate films: ${candidates.length}`);
    const result = { films: candidates, stats, listName, listLink, listRating };

    // Only a fully resolved crawl is worth a week: caching the survivors of a
    // partial one would drop every film that failed from the picks until expiry.
    if (candidates.length && !candidates.some((f: any) => f.fetchFailed)) {
      setCachedSimilarPicks(currentSlug, { films: candidates, listName, listLink, listSlugs, listUids: listed.map((f) => f.uid), listLikes: likes, stats });
    }

    return result;
  } catch (error) {
    console.error('findSimilarPicks error:', error);

    return { films: [], listName: null, listLink: null, error: true };
  }
}

