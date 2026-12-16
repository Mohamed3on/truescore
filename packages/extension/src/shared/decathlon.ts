import { npsStats } from './utils';
import { cacheGet, cacheGetMaybe, cacheSet, cacheSetMaybe, NEG_TTL } from './cache';
import { SEARCH_MAX } from './review-search';
import { RECENT_REVIEWS } from './recency';

// The Asia-Pacific shops run their own storefront, whose review routes answer in
// the EU routes' shapes. Their `range` is inclusive and can't be empty, so the
// stats come with one review.
const APAC = new Set(['co.th', 'sg', 'my', 'ph', 'co.id', 'vn', 'com.hk', 'tw', 'co.kr', 'co.jp', 'com.au', 'com.kh']);

// Malta runs Decathlon's PrestaShop storefront ("oneshop"). Its review route
// answers in the EU routes' shapes, wrapped in `data`, but counts pages from 1, and
// `page=1` redirects into a failed fetch, so the first page leaves it out.
const ONESHOP = new Set(['mt']);

// Their rating line, the same on listing tiles and product pages.
export const APAC_RATING = '[data-testid="productHitReviewStarBox"]';

// The EU shops' listing grid and carousels, their cards, and each card's product link.
export const EU_CONTAINERS = 'ul.product-grid, ul.carousel-slides-wrapper';
export const EU_CARD = `:is(${EU_CONTAINERS}) .product-card`;
export const CARD_LINK = 'a[href*="/p/"]';

export const getDecathlonSite = () => {
  const m = location.hostname.match(/\bdecathlon\.([a-z.]+)$/);

  if (!m) return null;
  const locale = document.documentElement.lang || 'en-US';
  const api = `https://www.decathlon.${m[1]}/api`;

  if (APAC.has(m[1])) {
    const reviews = (sku: string, from: number, to: number) =>
      `${api}/product/reviews/all?isDecathlonProduct=true&productIdentifier=${sku}&localeUnderscore=${locale.replace('-', '_')}&range=${from}-${to}`;

    return {
      apac: true,
      oneshop: false,
      newestFirst: true,
      statsUrl: (sku: string) => reviews(sku, 0, 0),
      reviewsUrl: (sku: string, size: number, page: number) => reviews(sku, page * size, (page + 1) * size - 1),
    };
  }

  if (ONESHOP.has(m[1])) {
    const reviews = (sku: string, size: number, page: number) =>
      `https://www.decathlon.${m[1]}/module/oneshop_reviews/api?action=load&modelCode=${sku}&nbItemsPerPage=${size}${page ? `&page=${page + 1}` : ''}`;

    return { apac: false, oneshop: true, newestFirst: true, statsUrl: (sku: string) => reviews(sku, 1, 0), reviewsUrl: reviews };
  }

  // The EU route takes only page, nbItemsPerPage (≥ 1) and rating — any other key,
  // sortBy included, is a 400 since 2026-11 — and its order isn't by date.
  const reviews = (sku: string, size: number, page: number) =>
    `${api}/reviews/${locale}/reviews-stats/${sku}/product?nbItemsPerPage=${size}&page=${page}`;

  return {
    apac: false,
    oneshop: false,
    newestFirst: false,
    statsUrl: (sku: string) => reviews(sku, 1, 0),
    reviewsUrl: reviews,
  };
};

export type DecathlonSite = NonNullable<ReturnType<typeof getDecathlonSite>>;

// URL pattern: /{locale}/p/{slug}/{productId}/{variantSku}
// `sku` (last segment, trailing digits) is what the reviews-stats API
// accepts. `productId` (parent code, second-to-last segment) is shared
// across color/size variants — use it for cache keys so all variants of
// the same product hit one cache entry. Falls back to sku when no parent
// segment is present, as on the Asia-Pacific shops: …/p/{slug}-{sku}.html. Their
// reviews API takes only 7-digit model codes (older 6-digit ones get a 400, on the
// host's own page too), and a marketplace item ends in a UUID instead.
export const extractDecathlonIds = (
  href: string = location.href,
): { productId: string; sku: string } | null => {
  let path: string;

  try { path = new URL(href, location.href).pathname; }
  catch { return null; }

  const i = path.indexOf('/p/');

  if (i < 0) return null;
  const parts = path.slice(i + 3).split('/').filter(Boolean);
  const last = parts.at(-1) ?? '';
  const sku = (last.match(/(\d{5,})$/) ?? last.match(/-(\d{7})\.html$/))?.[1];

  if (!sku) return null;
  const prev = parts.at(-2) ?? '';
  const productId = /^\d{5,}$/.test(prev) ? prev : sku;

  return { productId, sku };
};

// The product page's ids. A oneshop URL (/p/{supermodel}-{attribute}-{slug}.html)
// doesn't carry the model code its reviews are filed under; its variant picker does.
export const pageDecathlonIds = () => {
  const model = document.querySelector('os-product-variants')?.getAttribute('model-id');

  return model ? { productId: model, sku: model } : extractDecathlonIds();
};

const CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days
const REVIEWS_TTL = 7 * 24 * 60 * 60 * 1000;

// Decathlon hands over a page as large as asked, but big ones fail (500) now and
// then — a 20,000-review page (25 MB) did — so the full set comes in pages this
// size, each tried up to three times.
const REVIEWS_PAGE = 5000;

export const fetchStats = async (site: DecathlonSite, sku: string, productId: string) => {
  const cacheKey = `nps_stats_${productId}`;
  const cached = await cacheGet(cacheKey, CACHE_TTL);

  if (cached) return cached;

  const res = await fetch(site.statsUrl(sku));

  if (!res.ok) return null;
  const json = await res.json();
  const stats = (json?.data ?? json)?.stats ?? null;

  if (stats) cacheSet(cacheKey, stats);

  return stats;
};

export const getScoreFromStats = (stats: any) => {
  const dist = stats?.ratingDistribution;

  if (!dist?.length) return null;
  let total = 0, five = 0, one = 0;

  for (const { code, value } of dist) {
    total += value;

    if (code === '5') five = value;

    if (code === '1') one = value;
  }

  if (total === 0) return null;

  return npsStats(five, one, total);
};

export interface DktReview { rating: number; title: string; body: string; date: string }

export const reviewToText = (r: DktReview) => [r.title, r.body].filter(Boolean).join(': ').trim();

const fetchJson = async (url: string, tries = 3): Promise<any> => {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url).catch(() => null);

    if (res?.ok) return res.json().then((json) => json?.data ?? json);

    if (attempt >= tries) throw new Error(`Decathlon reviews ${res?.status ?? 'unreachable'}`);
    await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
  }
};

// Appends the page's reviews not `seen` yet to `into`, each with its 1–5 rating.
// Rating-only reviews stay in — they count toward the recent gauge even with no
// prose for the summarizer.
const addReviews = (json: any, into: DktReview[], seen = new Set<string>()) => {
  for (const r of json?.reviews ?? []) {
    const review: DktReview = {
      rating: Number(r.rating?.code) || 0,
      title: r.title || '',
      body: r.comment || '',
      date: String(r.publisherDate || '').slice(0, 10),
    };

    const id = String(r.id ?? '') || reviewToText(review);

    if (!id || seen.has(id)) continue;
    seen.add(id);
    into.push(review);
  }

  return into;
};

// Newest first: where the route sorts by date, the newest RECENT_REVIEWS in one
// small request, so the gauge needn't wait; where it can't (the EU shops), the
// gauge reads the whole set, sorted here. Every review
// up to SEARCH_MAX for the Sample and the search — its first page at once, the
// rest when `total` says how many there are. The whole set is kept a week in
// IndexedDB — only once complete, or a failed page's hole would be served for the
// week. `v3`: entries were the newest 500 as plain texts before.
export const fetchReviews = (site: DecathlonSite, sku: string, productId: string, total: Promise<number>) => {
  const cacheKey = `dkt-reviews-v3-${productId}`;
  const cached: Promise<DktReview[] | null> = cacheGet(cacheKey, (reviews) => (reviews.length ? REVIEWS_TTL : NEG_TTL));

  const all = cached.then(async (hit) => {
    if (hit) return hit;
    const first = fetchJson(site.reviewsUrl(sku, REVIEWS_PAGE, 0));
    const pageCount = Math.ceil(Math.min(await total, SEARCH_MAX) / REVIEWS_PAGE);

    const pages = await Promise.allSettled([
      first,
      ...Array.from({ length: pageCount - 1 }, (_, i) => fetchJson(site.reviewsUrl(sku, REVIEWS_PAGE, i + 1))),
    ]);

    const reviews: DktReview[] = [];
    const seen = new Set<string>();

    for (const page of pages) if (page.status === 'fulfilled') addReviews(page.value, reviews, seen);

    if (!site.newestFirst) reviews.sort((a, b) => b.date.localeCompare(a.date));

    // Parsed-but-empty tombstones briefly (see the TTL above).
    if (pages.every((page) => page.status === 'fulfilled')) cacheSet(cacheKey, reviews);

    return reviews;
  });

  const recent = cached.then((hit) => hit ?? (site.newestFirst
    ? fetchJson(site.reviewsUrl(sku, RECENT_REVIEWS, 0)).then((json) => addReviews(json, []), () => all)
    : all));

  return { recent, all };
};


// The reviewers' fit verdicts (the sizometer), each a share of all of them, from too small to too large.
const FIT_LABELS = ['Too small', 'Slightly small', 'As expected', 'Slightly large', 'Too large'];

export const fitOf = (stats: any) => {
  const dist: { code: string; value: number }[] = stats?.fitDistribution ?? [];
  const total = dist.reduce((s, f) => s + f.value, 0);

  if (!total) return null;
  const asExpected = dist.find((f) => f.code === 'as_expected');

  return {
    total,
    asExpectedPct: asExpected ? Math.round((asExpected.value / total) * 100) : 0,
    rows: dist.map((f, i) => ({ label: FIT_LABELS[i], pct: Math.round((f.value / total) * 100) })),
  };
};

// A listing card's score, of `total` reviews; a product already scored is cached.
export const fetchScore = async (site: DecathlonSite, sku: string, productId: string, fetcher: (url: string) => Promise<Response> = fetch) => {
  const key = `nps_score_v2_${productId}`; // v2: scores keep their sign (netScore)
  const cached = await cacheGetMaybe(key, CACHE_TTL);

  if (cached) return cached.value;

  const res = await fetcher(site.statsUrl(sku));

  if (!res.ok) return null;
  const dist = (await res.json())?.stats?.ratingDistribution ?? [];

  let total = 0, five = 0, one = 0;

  for (const { code, value } of dist) {
    total += value;

    if (code === '5') five = value;

    if (code === '1') one = value;
  }

  const result = total ? { ...npsStats(five, one, total), total } : null;
  cacheSetMaybe(key, result);

  return result;
};
