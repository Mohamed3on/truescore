// A Booking hotel's newest reviews as the hotel panel reads them: ReviewList
// pages for one filter (traveler type, text, topics), the panel's net share and
// its guest and room splits. Shared with the MCP server's reader.
import { cacheGet, cacheSet } from './cache';
import { BOOKING_TRAVELERS } from './booking-reviews';

export const graphqlEndpoint = 'https://www.booking.com/dml/graphql?';
export const MIN_REVIEWS_PER_GROUP = 3;
const PAGE_SIZE = 25;
export const DEFAULT_REVIEW_LIMIT = 500;
export const REVIEW_LIMIT_OPTIONS = [100, 200, 500];
const REVIEWS_CACHE_TTL = 24 * 60 * 60 * 1000;
export const ALL_TRAVELERS = '';
export const ALL_TRAVELERS_CACHE_TOKEN = 'all';

export type Review = {
  reviewScore: number;
  reviewUrl?: string;
  isTranslatable?: boolean;
  bookingDetails: {
    customerType: string;
    roomType?: { name: string } | null;
    checkoutDate?: string | null;
  };
  textDetails?: {
    title?: string | null;
    positiveText?: string | null;
    negativeText?: string | null;
  } | null;
};

export type HotelData = { hotelId: string; destId: string; hotelCountryCode: string };

export type TravelerFilter = { name: string; value: string; count: number };

export type TopicFilter = { id: number; name: string; isSelected?: boolean };

export type ReviewsPayload = { reviews: Review[]; travelerFilters: TravelerFilter[]; topicFilters: TopicFilter[] };

export type ReviewFilterState = {
  travelerType: string;
  searchText: string;
  reviewLimit: number;
  selectedTopicIds: number[];
};

const GUEST_LABELS = new Map([
  ['COUPLE', 'Couple'],
  ['SOLO_TRAVELER', 'Solo'],
  ['GROUP_OF_FRIENDS', 'Group'],
  ['FAMILY_WITH_YOUNG_CHILDREN', 'Family (young)'],
  ['FAMILY_WITH_OLDER_CHILDREN', 'Family (older)'],
  ['BUSINESS_TRAVELER', 'Business'],
  ['REVIEW_FROM_A_FAMILY_WITH_CHILDREN', 'Family'],
]);

export const FALLBACK_TRAVELER_FILTERS: TravelerFilter[] = BOOKING_TRAVELERS.map((traveler) => ({ ...traveler, count: 0 }));

export const FALLBACK_TOPIC_FILTERS: TopicFilter[] = [
  { id: 249, name: 'Location' },
  { id: 270, name: 'Room' },
  { id: 258, name: 'Quiet' },
  { id: 245, name: 'Breakfast' },
  { id: 276, name: 'Clean' },
  { id: 254, name: 'Bed' },
  { id: 261, name: 'Kitchen' },
  { id: 288, name: 'Car' },
  { id: 252, name: 'Noise' },
  { id: 275, name: 'Loud' },
  { id: 251, name: 'Beach' },
  { id: 255, name: 'Bathroom' },
  { id: 246, name: 'Parking' },
  { id: 278, name: 'Suite' },
  { id: 257, name: 'View' },
  { id: 280, name: 'Toilet' },
  { id: 296, name: 'Coffee' },
  { id: 291, name: 'Heat' },
  { id: 289, name: 'Window' },
  { id: 263, name: 'Shower' },
  { id: 284, name: 'Private' },
  { id: 260, name: 'Lift' },
  { id: 264, name: 'English' },
];

export const formatGuest = (value: string) =>
  GUEST_LABELS.get(value) ||
  value.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (char) => char.toUpperCase());

export const formatRoom = (value: string) => value.replace(/\s+/g, ' ').trim();

export const scoreOf = (reviews: Review[]) => {
  const net = reviews.reduce(
    (acc, review) => acc + (review.reviewScore >= 9 ? 1 : review.reviewScore <= 2 ? -1 : 0),
    0,
  );

  return reviews.length ? Math.round((net / reviews.length) * 100) : 0;
};

export const groupBy = (
  reviews: Review[],
  key: (review: Review) => string | undefined,
  format: (value: string) => string,
) => {
  const map = new Map<string, Review[]>();

  for (const review of reviews) {
    const rawKey = key(review);

    if (!rawKey) continue;

    if (!map.has(rawKey)) map.set(rawKey, []);
    map.get(rawKey)!.push(review);
  }

  return [...map.entries()]
    .flatMap(([label, groupedReviews]) => (groupedReviews.length >= MIN_REVIEWS_PER_GROUP
      ? [{ label: format(label), count: groupedReviews.length, pct: scoreOf(groupedReviews), reviews: groupedReviews }]
      : []))
    .sort((a, b) => b.count - a.count);
};

// What a guest liked and disliked, a line each.
export const formatLikes = (review: Review) => {
  const positive = review.textDetails?.positiveText?.trim();
  const negative = review.textDetails?.negativeText?.trim();

  return [positive ? `Liked: ${positive}` : '', negative ? `Disliked: ${negative}` : ''].filter(Boolean).join('\n');
};

export const normalizeSearchText = (value: string) => value.trim();

export const normalizeTopicIds = (ids: number[]) =>
  [...new Set(ids.filter((id) => Number.isFinite(id)))].sort((a, b) => a - b);

export const cacheSuffix = ({ travelerType, searchText, selectedTopicIds }: ReviewFilterState) => {
  const traveler = travelerType || ALL_TRAVELERS_CACHE_TOKEN;
  const text = normalizeSearchText(searchText);
  const topics = normalizeTopicIds(selectedTopicIds);
  const parts = [traveler];

  if (text) parts.push(`text-${encodeURIComponent(text.toLowerCase()).slice(0, 80)}`);

  if (topics.length) parts.push(`topics-${topics.join('-')}`);

  return parts.join('-');
};

export const normalizeReviewLimit = (limit: number) =>
  REVIEW_LIMIT_OPTIONS.includes(limit) ? limit : DEFAULT_REVIEW_LIMIT;

const cacheKeyFor = (hotelId: string, filterState: ReviewFilterState) =>
  `bk-reviews-v5-${hotelId}-${cacheSuffix(filterState)}-${normalizeReviewLimit(filterState.reviewLimit)}`;

// ReviewList's filters: the search text always, the traveler type and topics only when set.
type ReviewListFilters = { text: string; customerType?: string; selectedTopics?: number[] };

const reviewListFilters = (filterState: ReviewFilterState): ReviewListFilters => {
  const filters: ReviewListFilters = { text: normalizeSearchText(filterState.searchText) };

  if (filterState.travelerType) filters.customerType = filterState.travelerType;

  if (filterState.selectedTopicIds.length) filters.selectedTopics = normalizeTopicIds(filterState.selectedTopicIds);

  return filters;
};

const createPayload = (
  { hotelId, destId, hotelCountryCode }: HotelData,
  skip: number,
  filterState: ReviewFilterState,
) => ({
  operationName: 'ReviewList',
  variables: {
    input: {
      hotelId: parseInt(hotelId, 10),
      hotelCountryCode,
      ufi: parseInt(destId, 10),
      sorter: 'NEWEST_FIRST',
      filters: reviewListFilters(filterState),
      skip,
      limit: PAGE_SIZE,
    },
  },
  extensions: {},
  query: `query ReviewList($input: ReviewListFrontendInput!) {
    reviewListFrontend(input: $input) {
      ... on ReviewListFrontendResult {
        customerTypeFilter {
          count
          name
          value
        }
        topicFilters {
          id
          name
          isSelected
          translation { id name }
        }
        reviewCard {
          reviewScore
          reviewUrl
          isTranslatable
          guestDetails { countryName }
          bookingDetails { customerType roomType { name } checkoutDate }
          textDetails { title positiveText negativeText }
        }
      }
    }
  }`,
});

const fetchReviewPage = (hotelData: HotelData, skip: number, filterState: ReviewFilterState) =>
  fetch(graphqlEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(createPayload(hotelData, skip, filterState)),
  }).then((response) => (response.ok ? response.json() : null));

const normalizeFilterName = (name: string, fallback: string) =>
  (name || fallback).replace(/\s*\(\d+\)\s*$/, '').trim();

const normalizeTravelerFilters = (filters: TravelerFilter[] | undefined) => {
  const seen = new Set<string>();
  const normalized: TravelerFilter[] = [];

  for (const filter of filters || []) {
    if (!filter.value || seen.has(filter.value)) continue;
    const name = normalizeFilterName(filter.name, filter.value);

    if (filter.value === 'ALL' || name.toLowerCase() === 'all') continue;
    seen.add(filter.value);
    normalized.push({
      name,
      value: filter.value,
      count: filter.count || 0,
    });
  }

  return normalized.length ? normalized : FALLBACK_TRAVELER_FILTERS;
};

const normalizeTopicFilters = (filters: any[] | undefined) => {
  const seen = new Set<number>();
  const normalized: TopicFilter[] = [];

  for (const filter of filters || []) {
    const id = Number(filter.id);

    if (!Number.isFinite(id) || seen.has(id)) continue;
    seen.add(id);
    normalized.push({
      id,
      name: filter.translation?.name || filter.name || String(id),
      isSelected: Boolean(filter.isSelected),
    });
  }

  return normalized.length ? normalized : FALLBACK_TOPIC_FILTERS;
};

export const fetchRecentReviews = async (
  hotelData: HotelData,
  filterState: ReviewFilterState,
): Promise<ReviewsPayload> => {
  const reviewLimit = normalizeReviewLimit(filterState.reviewLimit);
  const cacheKey = cacheKeyFor(hotelData.hotelId, { ...filterState, reviewLimit });
  const cached = await cacheGet(cacheKey, REVIEWS_CACHE_TTL);

  if (cached) {
    return {
      reviews: Array.isArray(cached) ? cached : cached.reviews || [],
      travelerFilters: normalizeTravelerFilters(cached.travelerFilters),
      topicFilters: normalizeTopicFilters(cached.topicFilters),
    };
  }

  const pageCount = Math.ceil(reviewLimit / PAGE_SIZE);

  const pages = Array.from({ length: pageCount }, (_, index) =>
    fetchReviewPage(hotelData, index * PAGE_SIZE, filterState),
  );

  const results = await Promise.allSettled(pages);

  const fulfilled = results.filter(
    (result): result is PromiseFulfilledResult<any> => result.status === 'fulfilled',
  );

  const reviews: Review[] = fulfilled
    .flatMap((result) => result.value?.data?.reviewListFrontend?.reviewCard || []);

  const travelerFilters = normalizeTravelerFilters(
    fulfilled
      .map((result) => result.value?.data?.reviewListFrontend?.customerTypeFilter)
      .find((filters) => Array.isArray(filters) && filters.length),
  );

  const topicFilters = normalizeTopicFilters(
    fulfilled
      .map((result) => result.value?.data?.reviewListFrontend?.topicFilters)
      .find((filters) => Array.isArray(filters) && filters.length),
  );

  const payload = { reviews, travelerFilters, topicFilters };

  if (reviews.length) cacheSet(cacheKey, payload);

  return payload;
};

