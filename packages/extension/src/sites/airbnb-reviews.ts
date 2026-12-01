const REVIEWS_HASH = 'cfdc3ffbe997a618795fc5a8f9a9b484054ce9be68c8788cd2ffda999934c5ae';
const PAGE_SIZE = 50; // Airbnb caps a reviews query at 50, even when asked for 100.
const MAX_REVIEW_CHARS = 1500;

type Review = {
  id?: string;
  rating?: number;
  comments?: string | null;
  localizedReview?: { comments?: string | null } | null;
  localizedCommentV2?: { comments?: string | null } | null;
  reviewer?: { firstName?: string | null } | null;
  reviewee?: { firstName?: string | null } | null;
  response?: string | null;
  localizedDate?: string | null;
  localizedReviewerLocation?: string | null;
  language?: string | null;
  createdAt?: string | null;
};

type ReviewPage = { reviews: Review[]; metadata?: { reviewsCount?: number } };

// `meta`: the guest, the month they reviewed and where they are from (or how long
// they have been on Airbnb), and `reply` the host's answer, for the review
// card a receipt opens.
// `original`: the guest's own words, when `text` is Airbnb's translation of them.
export type AirbnbSampleReview = { rating: number; text: string; original?: string; date?: string; meta?: string; reply?: { by?: string; text: string } };

export type AirbnbReviewSample = { reviews: AirbnbSampleReview[]; sampled: number; lowRated: number; total: number };

// A sampled review as the model reads it: its stars, then what the guest wrote.
export const sampleText = (r: AirbnbSampleReview) => `${r.rating}★ ${r.text}`;

const reviewText = (html: string): string => {
  const withBreaks = html.replace(/<br\s*\/?>/gi, '\n');
  const plain = new DOMParser().parseFromString(withBreaks, 'text/html').body.textContent || '';

  return plain.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n[ \t]*/g, '\n').trim().slice(0, MAX_REVIEW_CHARS);
};

const languageName = (code: string) => {
  try { return new Intl.DisplayNames([document.documentElement.lang || 'en'], { type: 'language' }).of(code) || code; }
  catch { return code; }
};

// A review in the reader's language where Airbnb translated it, keeping the
// guest's own words beside it. Null without text or stars.
const toSampleReview = (review: Review): AirbnbSampleReview | null => {
  const ownWords = reviewText(review.comments || '');
  const text = reviewText(review.localizedReview?.comments || review.localizedCommentV2?.comments || '') || ownWords;

  if (!text || !review.rating) return null;
  const original = ownWords && ownWords !== text ? ownWords : '';
  const meta = [review.reviewer?.firstName, review.localizedDate, review.localizedReviewerLocation, original && review.language && `Translated from ${languageName(review.language)}`].filter(Boolean).join(' · ');
  const reply = review.response && reviewText(review.response);

  return { rating: review.rating, text, ...(original && { original }), ...(review.createdAt && { date: review.createdAt }), ...(meta && { meta }), ...(reply && { reply: { by: review.reviewee?.firstName || undefined, text: reply } }) };
};

const uniqueReviews = (reviews: Review[]): AirbnbSampleReview[] => {
  const seen = new Set<string>();

  return reviews.flatMap((review) => {
    if (!review.id || seen.has(review.id)) return [];
    seen.add(review.id);
    const sampled = toSampleReview(review);

    return sampled ? [sampled] : [];
  });
};

export const selectAirbnbReviewSample = (lowest: Review[], relevant: Review[], total: number): AirbnbReviewSample => {
  const reviews = uniqueReviews([...lowest, ...relevant]);

  return { reviews, sampled: reviews.length, lowRated: reviews.filter((r) => r.rating < 5).length, total: Math.max(total, reviews.length) };
};

const getApiKey = (): string | null => {
  try {
    return JSON.parse(document.getElementById('data-initializer-bootstrap')?.textContent || '{}')['layout-init']?.api_config?.key || null;
  } catch { return null; }
};

type PageRequest = { sortingPreference: 'RATING_ASC' | 'BEST_QUALITY' | 'MOST_RECENT'; offset?: number; query?: string };

const reviewPage = async (id: string, apiKey: string, { sortingPreference, offset = 0, query }: PageRequest): Promise<ReviewPage> => {
  const url = new URL(`/api/v3/StaysPdpReviewsQuery/${REVIEWS_HASH}`, location.origin);
  url.searchParams.set('operationName', 'StaysPdpReviewsQuery');
  url.searchParams.set('locale', document.documentElement.lang || 'en');
  url.searchParams.set('variables', JSON.stringify({
    id: btoa(`StayListing:${id}`),
    pdpReviewsRequest: { fieldSelector: 'for_p3_translation_only', forPreview: false, showingTranslationButton: false, limit: PAGE_SIZE, offset: String(offset), first: PAGE_SIZE, sortingPreference, ...(query && { query }) },
  }));
  url.searchParams.set('extensions', JSON.stringify({ persistedQuery: { version: 1, sha256Hash: REVIEWS_HASH } }));

  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'X-Airbnb-API-Key': apiKey, 'X-CSRF-Without-Token': '1' },
  });

  if (!response.ok) throw new Error('Airbnb reviews could not be loaded.');
  // SAFETY: Airbnb's own reviews payload; `reviews` is checked to be an array just
  // below, and every Review field is optional and read with fallbacks.
  const page = (await response.json())?.data?.presentation?.stayProductDetailPage?.reviews as ReviewPage | undefined;

  if (!Array.isArray(page?.reviews)) throw new Error('Airbnb reviews could not be read.');

  return page;
};

const requireApiKey = () => {
  const apiKey = getApiKey();

  if (!apiKey) throw new Error('Airbnb review access is unavailable on this page.');

  return apiKey;
};

export const fetchAirbnbReviewSample = async (id: string): Promise<AirbnbReviewSample> => {
  const apiKey = requireApiKey();

  const [lowest, relevant] = await Promise.all([
    reviewPage(id, apiKey, { sortingPreference: 'RATING_ASC' }),
    reviewPage(id, apiKey, { sortingPreference: 'BEST_QUALITY' }),
  ]);

  return selectAirbnbReviewSample(lowest.reviews, relevant.reviews, lowest.metadata?.reviewsCount || relevant.metadata?.reviewsCount || 0);
};

// The most reviews the search box downloads; past it, it searches through
// Airbnb's own search, which reads only each guest's own words.
export const AIRBNB_SEARCH_MAX = 2000;
const PARALLEL_PAGES = 5;

// Every review, newest first, up to AIRBNB_SEARCH_MAX: a few pages at a time,
// since Airbnb flags a burst.
export const fetchAllAirbnbReviews = async (id: string, total: number): Promise<AirbnbSampleReview[]> => {
  const apiKey = requireApiKey();
  const offsets = Array.from({ length: Math.ceil(Math.min(total, AIRBNB_SEARCH_MAX) / PAGE_SIZE) }, (_, i) => i * PAGE_SIZE);
  const pages: Review[][] = [];

  for (let i = 0; i < offsets.length; i += PARALLEL_PAGES) {
    const batch = await Promise.all(offsets.slice(i, i + PARALLEL_PAGES).map((offset) => reviewPage(id, apiKey, { sortingPreference: 'MOST_RECENT', offset })));
    pages.push(...batch.map((page) => page.reviews));
  }

  return uniqueReviews(pages.flat());
};

// Airbnb's own search for one term, over every review: its first page, and how many match.
export const searchAirbnbReviews = async (id: string, term: string): Promise<{ reviews: AirbnbSampleReview[]; total: number }> => {
  const page = await reviewPage(id, requireApiKey(), { sortingPreference: 'MOST_RECENT', query: term });
  const reviews = uniqueReviews(page.reviews);

  return { reviews, total: page.metadata?.reviewsCount ?? reviews.length };
};
