import { npsStats } from './utils';
import { cacheGet, cacheGetMaybe, cacheSet, cacheSetMaybe, NEG_TTL } from './cache';
import { createThrottledFetcher } from './throttled-fetch';
import { SEARCH_MAX } from './review-search';
import { RECENT_REVIEWS } from './recency';
import { tallyVariationDims } from './variation-table';

// IKEA's tugc public API (ratings, reviews) behind a static client id, and the
// item data a product page hydrates from: shared by the product page, the
// listing grids and the MCP server.

const CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
const REVIEWS_TTL = 7 * 24 * 60 * 60 * 1000;
const CLIENT_ID = 'a1047798-0fc4-446e-9616-0afe3256d0d7';

// A listing asks for every card at once.
const throttledFetch = createThrottledFetcher(8);

export const getLocale = () => {
  const parts = location.pathname.split('/').filter(Boolean);

  if (parts.length < 2) return null;

  return { country: parts[0], lang: parts[1] };
};

export const fetchRating = async (country: string, lang: string, itemNo: string) => {
  const cacheKey = `nps_ikea_${itemNo}`;
  const cached = await cacheGet(cacheKey, CACHE_TTL);

  if (cached) return cached;

  const res = await fetch(
    `https://web-api.ikea.com/tugc/public/v5/rating/${country}/${lang}/${itemNo}`,
    { headers: { 'x-client-id': CLIENT_ID } }
  );

  if (!res.ok) return null;
  const json = await res.json();
  const data = json?.[0] ?? null;

  if (data) cacheSet(cacheKey, data);

  return data;
};

const scoreFromDist = (dist: any[]) => {
  let total = 0, five = 0, one = 0;

  for (const { ratingType, ratingCount } of dist) {
    total += ratingCount;

    if (ratingType === 5) five = ratingCount;

    if (ratingType === 1) one = ratingCount;
  }

  if (total === 0) return null;

  return npsStats(five, one, total);
};

export const getScore = (data: any) => {
  const dist = data?.ratingDistribution;

  if (!dist?.length) return null;

  return scoreFromDist(dist);
};

// What the insights panel shows: the share who recommend it, and the sub-ratings
// (value for money, quality…) it was given, best first.
export const insightsOf = (data: any) => {
  const { secondaryRatings, totalRecommendedCount, totalNotRecommendedCount } = data;
  const recTotal = totalRecommendedCount + totalNotRecommendedCount;
  const recommend = recTotal > 0 ? { pct: Math.round((totalRecommendedCount / recTotal) * 100), count: totalRecommendedCount, total: recTotal } : null;

  const ratings: { label: string; ratingValue: number; ratingRange: number }[] = (secondaryRatings ?? [])
    .filter((a: any) => a.ratingValue > 0)
    .sort((a: any, b: any) => b.ratingValue - a.ratingValue);

  return { recommend, ratings };
};

export const fetchScore = async (country: string, lang: string, itemNo: string) => {
  const cacheKey = `nps_ikea_score_v2_${itemNo}`; // v2: scores keep their sign (netScore)
  const cached = await cacheGetMaybe(cacheKey, CACHE_TTL);

  if (cached) return cached.value;
  const pdpCached = await cacheGet(`nps_ikea_${itemNo}`, CACHE_TTL);

  if (pdpCached?.ratingDistribution) {
    const result = scoreFromDist(pdpCached.ratingDistribution);

    if (result) {
      cacheSet(cacheKey, result);

      return result;
    }
  }

  const res = await throttledFetch(
    `https://web-api.ikea.com/tugc/public/v5/rating/${country}/${lang}/${itemNo}`,
    { headers: { 'x-client-id': CLIENT_ID } }
  );

  if (!res.ok) return null;
  const json = await res.json();
  const dist = json?.[0]?.ratingDistribution;
  const result = dist?.length ? scoreFromDist(dist) : null;
  cacheSetMaybe(cacheKey, result);

  return result;
};

// itemNo: the variant (colour, size…) it reviews: an item's reviews include its variants'.
export interface IkeaReview { rating: number; title: string; body: string; date: string; itemNo?: string }

export const reviewToText = (r: IkeaReview): string => [r.title, r.body].filter(Boolean).join(': ').trim();

export const reviewFields = (r: IkeaReview) => ({ rating: r.rating, title: r.title, body: r.body, meta: r.date });

// One page of reviews, newest first (submissionOn desc), each with its 1–5 rating;
// null when the request fails. No country filter: the pool spans all markets and
// product variants — the same population the rating endpoint's totals (and so our
// overall score) cover.
const fetchPage = async (country: string, lang: string, itemNo: string, size: number): Promise<IkeaReview[] | null> => {
  const res = await fetch(`https://web-api.ikea.com/tugc/public/v5/reviews/${country}/${lang}/${itemNo}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-id': CLIENT_ID },
    body: JSON.stringify({
      filter: { and: [], not: [] },
      sort: [{ field: 'submissionOn', direction: 'desc' }],
      page: { size, number: 1 },
    }),
  }).catch(() => null);

  if (!res?.ok) return null;
  const json = await res.json();

  if (!Array.isArray(json)) return null;

  const seen = new Set<string>();
  const reviews: IkeaReview[] = [];

  for (const r of json) {
    const review: IkeaReview = {
      rating: Number(r.primaryRating?.ratingValue) || 0,
      title: r.title || '',
      body: r.text || '',
      date: String(r.submissionOn || '').slice(0, 10),
      itemNo: r.itemKey?.itemNo,
    };

    const id = String(r.id ?? '') || reviewToText(review);

    if (!id || seen.has(id)) continue;
    seen.add(id);
    reviews.push(review);
  }

  return reviews;
};

// The newest RECENT_REVIEWS in one small request, so the gauge needn't wait, and
// every review up to SEARCH_MAX in one more (IKEA hands over a page as large as
// asked; KALLAX's ~10.5k is 13 MB) for the Sample and the search. The whole set is
// kept a week.
export const fetchReviews = (country: string, lang: string, itemNo: string) => {
  const cacheKey = `ikea-reviews-v4-${itemNo}`;
  const cached: Promise<IkeaReview[] | null> = cacheGet(cacheKey, (reviews) => (reviews.length ? REVIEWS_TTL : NEG_TTL));

  const all = cached.then(async (hit) => {
    if (hit) return hit;
    const reviews = await fetchPage(country, lang, itemNo, SEARCH_MAX);

    // Empty result sets tombstone briefly too (see the TTL above).
    if (reviews) cacheSet(cacheKey, reviews);

    return reviews ?? [];
  });

  const recent = cached.then(async (hit) => hit ?? (await fetchPage(country, lang, itemNo, RECENT_REVIEWS)) ?? all);

  return { recent, all };
};

interface VariantOption { title: string; linkId: string; isSelected?: boolean }

// One dimension the item varies by: the colour picker's list is `allOptions`, the others' `options`.
interface VariantDim { title: string; selectedOption: string; options?: VariantOption[]; allOptions?: VariantOption[] }

interface PageProps {
  productStylePickerProps?: { variationStyles?: VariantDim[] };
  productSpecificationSectionProps?: { variations?: VariantDim[] };
  functionalSelectorProps?: { variations?: VariantDim[] };
}

// The item's variants, from the pickers in the page's hydration data — colour,
// size and add-ons such as a bed's slats: each one's item number and what it is
// ([['Farbe', 'Schwarzbraun'], ['Größe', '77x77 cm']]). A picker lists the items that
// differ from this one in its dimension alone, so each keeps this item's
// selection in the rest. The page also carries other products' pickers: only
// the one selecting this item counts.
export const variants = (itemNo: string) => {
  const out = new Map<string, [string, string][]>();

  for (const script of document.querySelectorAll('script[type="text/hydrate"]')) {
    if (!script.textContent?.includes('pageProps')) continue;
    // SAFETY: IKEA's hydration data holds route loaders by index; any field may be missing.
    const loaders = JSON.parse(script.textContent) as Record<string, { loaderData?: { pageProps?: PageProps } } | null>;

    for (const loader of Object.values(loaders)) {
      const props = loader?.loaderData?.pageProps;

      const dims = [props?.productStylePickerProps?.variationStyles, props?.productSpecificationSectionProps?.variations, props?.functionalSelectorProps?.variations]
        .flatMap((list) => list ?? [])
        .map((d) => ({ title: d.title.trim(), selected: d.selectedOption, options: d.allOptions ?? d.options ?? [] }));

      if (!dims.some((d) => d.options.some((o) => o.isSelected && o.linkId === itemNo))) continue;

      for (const dim of dims) {
        for (const option of dim.options) out.set(option.linkId, dims.map((d): [string, string] => [d.title, d === dim ? option.title : d.selected]));
      }

      return out;
    }
  }

  return out;
};

// The reviews ranked by the variant each one reviews, as `variants` names them.
export const variationDims = (reviews: IkeaReview[], values: Map<string, [string, string][]>) =>
  tallyVariationDims(reviews, { variationsOf: (r) => values.get(r.itemNo ?? '') ?? [], ratingOf: (r) => r.rating });
