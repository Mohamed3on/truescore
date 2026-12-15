import { npsStats } from './utils';
import { cacheGet, cacheGetMaybe, cacheSet, cacheSetMaybe } from './cache';
import { createThrottledFetcher } from './throttled-fetch';
import type { VarDim } from './variation-table';
import { z } from 'zod';

// Uniqlo's commerce API: a product's reviews with its aggregate rating, and the
// per-colour / per-size breakdown read from them. Shared by the product page,
// the listing grids and the MCP server.

// New products gain reviews fast, so a month-old score can be badly stale
// (a 2-review hat that has since passed 50): a week, for the page and the grids.
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_PAGES = 4; // 25 reviews/page — 100 reviews is plenty for the variation breakdown

// A listing asks for every card at once.
const throttledFetch = createThrottledFetcher(8);

export const getLocale = () => {
  const parts = location.pathname.split('/').filter(Boolean);

  if (parts.length < 2) return null;

  return { country: parts[0], lang: parts[1] };
};

// One round-trip: fetch all MAX_PAGES in parallel (the API caps `limit` at 25, so 4 pages =
// 100 reviews). Page 0's response also carries the aggregate `rating`. Reviews are deduped by
// id in case the API clamps an out-of-range offset. Cached a week, so it's paid ~once per product.
export const fetchReviewData = async (country: string, lang: string, productId: string) => {
  const cacheKey = `nps_uniqlo_v3_${productId}`;
  const cached = await cacheGet(cacheKey, CACHE_TTL);

  if (cached) return cached;

  const headers = { 'x-fr-clientid': `uq.${country}.web-spa` };

  const page = (offset: number) =>
    fetch(
      `https://www.uniqlo.com/${country}/api/commerce/v5/${lang}/products/${productId}/reviews?limit=25&offset=${offset}&sort=submission_time&httpFailure=true`,
      { headers }
    )
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);

  const pages = await Promise.all(Array.from({ length: MAX_PAGES }, (_, i) => page(i * 25)));
  const rating = pages[0]?.result?.rating ?? null;

  if (!rating) return null;

  const reviews: any[] = [];
  const seen = new Set<unknown>();

  for (const p of pages) {
    for (const rv of p?.result?.reviews ?? []) {
      const id = rv.reviewId ?? rv.bvId ?? `${rv.name}-${rv.createDate}`;

      if (seen.has(id)) continue;
      seen.add(id);
      // Kept: the variation-breakdown fields plus the review prose the LLM summary needs.
      reviews.push({
        purchasedSize: rv.purchasedSize,
        purchasedColorName: rv.purchasedColorName,
        rate: rv.rate,
        fit: rv.fit,
        title: rv.title,
        comment: rv.comment,
      });
    }
  }

  const data = { rating, reviews };
  cacheSet(cacheKey, data);

  return data;
};

export const getScore = (rating: any) => {
  const rc = rating?.rateCount;

  if (!rc) return null;
  const { one = 0, two = 0, three = 0, four = 0, five = 0 } = rc;
  const total = one + two + three + four + five;

  if (total === 0) return null;

  return { ...npsStats(five, one, total), total };
};

// Match the page score: 5★ → +1, 1★ → −1, everything else neutral.
const polarity = (rate: number) => (rate >= 5 ? 1 : rate <= 1 ? -1 : 0);

// Reviews syndicate across locales, so the same colour shows localized names
// ("56 OLIVGRÜN" / "56 VERT OLIVE"). They share a numeric code prefix — merge on it.
const colorCode = (name: string) => {
  const t = (name || '').trim();

  return t.match(/^\d+/)?.[0] || t;
};

const fitText = (fit: number) => (fit < 2.4 ? 'runs small' : fit > 3.6 ? 'runs large' : 'true to size');

interface DimStat { label: string; net: number; n: number; fit: number | null; reviews: any[]; }

// A review's fit rating; reviewers who skipped it count toward the row but not its fit.
const ReviewFit = /* @__PURE__ */ z.number();

const aggregate = (
  reviews: any[],
  keyFn: (r: any) => string,
  labelFn: (r: any) => string
): DimStat[] => {
  const groups = new Map<string, { net: number; n: number; fitSum: number; fitN: number; labels: Map<string, number>; reviews: any[] }>();

  for (const r of reviews) {
    const key = keyFn(r);

    if (!key) continue;
    let g = groups.get(key);

    if (!g) groups.set(key, (g = { net: 0, n: 0, fitSum: 0, fitN: 0, labels: new Map(), reviews: [] }));
    g.net += polarity(r.rate);
    g.n++;
    g.reviews.push(r);

    const fit = ReviewFit.safeParse(r.fit);

    if (fit.success) { g.fitSum += fit.data; g.fitN++; }

    const lbl = (labelFn(r) || '').trim();

    if (lbl) g.labels.set(lbl, (g.labels.get(lbl) ?? 0) + 1);
  }

  return [...groups.entries()]
    .map(([key, g]) => ({
      // Most-frequent full colour name (e.g. "30 NATURAL"); fall back to the code if unnamed.
      label: [...g.labels.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || key,
      net: g.net,
      n: g.n,
      fit: g.fitN ? g.fitSum / g.fitN : null,
      reviews: g.reviews,
    }))
    .sort((a, b) => b.net - a.net || b.n - a.n);
};

// The ranked Colour and Size dimensions the variation card shows: each with two
// or more values, else none.
export const variationDims = (reviews: any[]): VarDim<any>[] => {
  if (!reviews?.length) return [];

  // Colour leads: side-by-side doesn't fit (the product column is a fixed 376px),
  // so the more browsable dimension gets the default tab.
  const dims = [
    { label: 'Colour', rows: aggregate(reviews, (r) => colorCode(r.purchasedColorName), (r) => r.purchasedColorName) },
    { label: 'Size', rows: aggregate(reviews, (r) => r.purchasedSize, (r) => r.purchasedSize) },
  ].filter((d) => d.rows.length >= 2);

  return dims.map((d) => ({
    label: d.label,
    rows: d.rows.map((r) => ({
      label: r.label,
      score: r.net,
      n: r.n,
      meta: `${r.n} review${r.n === 1 ? '' : 's'}` + (r.fit != null && r.n >= 3 ? ` · ${fitText(r.fit)}` : ''),
      reviews: r.reviews,
    })),
  }));
};

const FIT_LABELS = ['Too small', 'Slightly small', 'True to size', 'Slightly large', 'Too large'];

// The aggregate fit (1 too small … 5 too large) as the insights panel words it.
export const fitLabel = (fit: number) => FIT_LABELS[Math.min(4, Math.max(0, Math.round(fit) - 1))];

const scoreFromRateCount = (rc: any) => {
  const { one = 0, two = 0, three = 0, four = 0, five = 0 } = rc;
  const total = one + two + three + four + five;

  if (total === 0) return null;

  return npsStats(five, one, total);
};

export const fetchScore = async (country: string, lang: string, productId: string) => {
  const cacheKey = `nps_uniqlo_score_v2_${productId}`; // v2: scores keep their sign (netScore)
  // Prefer the product page's cache when it has one: its aggregate rating carries
  // the same star counts this would fetch.
  const rateCount = (await cacheGet(`nps_uniqlo_v3_${productId}`, CACHE_TTL))?.rating?.rateCount;

  if (rateCount) {
    const result = scoreFromRateCount(rateCount);

    if (result) {
      cacheSet(cacheKey, result);

      return result;
    }
  }

  const cached = await cacheGetMaybe(cacheKey, CACHE_TTL);

  if (cached) return cached.value;

  const res = await throttledFetch(
    `https://www.uniqlo.com/${country}/api/commerce/v5/${lang}/products/${productId}/reviews?limit=1&offset=0&sort=submission_time&httpFailure=true`,
    { headers: { 'x-fr-clientid': `uq.${country}.web-spa` } }
  );

  if (!res.ok) return null;
  const json = await res.json();
  const result = scoreFromRateCount(json?.result?.rating?.rateCount ?? {});
  cacheSetMaybe(cacheKey, result);

  return result;
};

