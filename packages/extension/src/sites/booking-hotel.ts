// Booking.com hotel page - recent reviews scoreboard + summary
import { cacheGet, cacheSet } from '../shared/cache';
import { betterAlternativeRule, buildSummarizeWidget, DIVIDED_RULE } from '../shared/review-summary';
import { quoteCards } from '../shared/review-search';
import { mountSelect } from '../shared/select';
import { addCommas, el, npsColor } from '../shared/utils';
import { createIslandShell } from '../shared/score-island';
import { expectMount } from '../shared/breakage';
import { BOOKING_TRAVELERS, getBookingTraveler, sampleFor, SAMPLE, setBookingTraveler, travelerName, trueScoreOf } from '../shared/booking-reviews';

const graphqlEndpoint = 'https://www.booking.com/dml/graphql?';
const MIN_REVIEWS_PER_GROUP = 3;

// Fewer review texts than this make no Summary for a guest type or room, as in
// the variants table.
const MIN_ROW_SUMMARY_REVIEWS = 5;
const PAGE_SIZE = 25;
const FADE_BELOW = 5;
const DEFAULT_REVIEW_LIMIT = 500;
const REVIEW_LIMIT_OPTIONS = [100, 200, 500];
const REVIEWS_CACHE_TTL = 24 * 60 * 60 * 1000;
const ALL_TRAVELERS = '';
const ALL_TRAVELERS_CACHE_TOKEN = 'all';
const TEXT_FILTER_DEBOUNCE_MS = 500;

type Review = {
  reviewScore: number;
  reviewUrl?: string;
  isTranslatable?: boolean;
  bookingDetails: {
    customerType: string;
    roomType?: { name: string } | null;
  };
  textDetails?: {
    title?: string | null;
    positiveText?: string | null;
    negativeText?: string | null;
  } | null;
};

type Tier = { cls: string; color: string };

type HotelData = { hotelId: string; destId: string; hotelCountryCode: string };

type TravelerFilter = { name: string; value: string; count: number };

type TopicFilter = { id: number; name: string; isSelected?: boolean };

type ReviewsPayload = { reviews: Review[]; travelerFilters: TravelerFilter[]; topicFilters: TopicFilter[] };

type ReviewFilterState = {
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

const FALLBACK_TRAVELER_FILTERS: TravelerFilter[] = BOOKING_TRAVELERS.map((traveler) => ({ ...traveler, count: 0 }));

const FALLBACK_TOPIC_FILTERS: TopicFilter[] = [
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

const SUMMARY_PROMPT = `Analyze these hotel reviews. Focus on the stay itself: rooms, beds, cleanliness, noise, staff, breakfast, amenities, location, and value. Ignore booking flow, flights, transfers, or anything unrelated to the actual hotel experience.

ONLY include points mentioned by 2+ reviewers. Rank by frequency (most mentioned first). Each bullet should be one concrete point, e.g. "Rooms are clean but noticeably compact".

${DIVIDED_RULE}

${betterAlternativeRule('nearby hotel, apartment, or chain')}

End with a short summary: the gist of what guests say, anything to watch out for, and whether this is the best stay you can get for the price.`;

const formatGuest = (value: string) =>
  GUEST_LABELS.get(value) ||
  value.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (char) => char.toUpperCase());

const formatRoom = (value: string) => value.replace(/\s+/g, ' ').trim();

type RoomOffer = { price: string; value: number; row: Element; details: string };

const textOf = (node: Element | null | undefined) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';

// Size, beds and Booking's "We have 2 left", off a room type's first row.
const roomDetails = (row: Element) => [
  textOf(row.querySelector('.hprt-roomtype-room-size')),
  textOf(row.querySelector('.rt-bed-types')),
  textOf(row.querySelector('.thisRoomAvailabilityNew')).match(/\d+ left/)?.[0],
].filter(Boolean).join(' · ');

// Booking's rooms table lists the room types bookable for the searched dates,
// one row per rate, the name only on a type's first row; with no dates there is
// none, and null says so.
const readRoomOffers = () => {
  const offers = new Map<string, RoomOffer>();
  let name = '';
  let first: Element | null = null;

  for (const row of document.querySelectorAll('#hprt-table tbody tr')) {
    const nameEl = row.querySelector('.hprt-roomtype-icon-link');

    if (nameEl) {
      name = formatRoom(nameEl.textContent || '').toLowerCase();
      first = row;
    }

    const price = textOf(row.querySelector('.bui-price-display__value .prco-valign-middle-helper'));

    if (!name || !first || !price) continue;
    const value = Number(price.replace(/\D/g, ''));
    const best = offers.get(name);

    if (!best || value < best.value) offers.set(name, { price, value, row: first, details: roomDetails(first) });
  }

  return offers.size ? offers : null;
};

const offerEl = (offer: RoomOffer | undefined) => {
  if (!offer) {
    const gone = el('span', 'ts-bp-offer is-gone', 'Unavailable');
    gone.title = 'Not offered for your dates';

    return gone;
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ts-bp-offer';
  button.textContent = `${offer.price} ↓`;
  button.title = 'Cheapest rate for your dates: see it in the rooms table';
  // The row's own click and Enter open its Summary.
  button.addEventListener('keydown', (event) => event.stopPropagation());
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    offer.row.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
  });

  return button;
};

const TIER_NEG: Tier = { cls: 'neg', color: '#F87171' };
const TIER_MID: Tier = { cls: 'mid', color: '#E8B86D' };
const TIER_POS: Tier = { cls: 'pos', color: '#4ADE80' };
const tier = (pct: number): Tier => (pct < 50 ? TIER_NEG : pct < 65 ? TIER_MID : TIER_POS);

const getHotelCountryCode = () =>
  location.pathname.match(/\/hotel\/([a-z]{2})\//i)?.[1]?.toLowerCase() || 'us';

const scoreOf = (reviews: Review[]) => {
  const net = reviews.reduce(
    (acc, review) => acc + (review.reviewScore >= 9 ? 1 : review.reviewScore <= 2 ? -1 : 0),
    0,
  );

  return reviews.length ? Math.round((net / reviews.length) * 100) : 0;
};

const groupBy = (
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
const formatLikes = (review: Review) => {
  const positive = review.textDetails?.positiveText?.trim();
  const negative = review.textDetails?.negativeText?.trim();

  return [positive ? `Liked: ${positive}` : '', negative ? `Disliked: ${negative}` : ''].filter(Boolean).join('\n');
};

const formatReviewText = (review: Review) => {
  const title = review.textDetails?.title?.trim();

  return [title ? `Title: ${title}` : '', formatLikes(review)].filter(Boolean).join('\n').trim();
};

// Booking's own "Show translation": a review in another language, in the page's
// language. Asked for as its card opens; null when Booking has none.
const translations = new Map<string, Promise<Review['textDetails']>>();

const translate = (hotelId: string, reviewUrl: string) => {
  const known = translations.get(reviewUrl);

  if (known) return known;

  const pending = fetch(graphqlEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      operationName: 'TranslateReviewsBatch',
      variables: { input: { hotelId: Number(hotelId), reviewUrls: [reviewUrl] } },
      extensions: {},
      query: `query TranslateReviewsBatch($input: TranslateReviewsBatchInput!) {
        translateReviewsBatch(input: $input) {
          ... on TranslateReviewsBatchResult { translatedReviews { title positiveText negativeText translationProvider } }
        }
      }`,
    }),
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((json) => {
      const translated = json?.data?.translateReviewsBatch?.translatedReviews?.[0];

      return translated?.translationProvider ? translated : null;
    })
    .catch(() => null);

  translations.set(reviewUrl, pending);

  return pending;
};

// A review's card: Booking's 10-point score as stars (halved) and in full beside
// the guest and room, its title over what they liked and disliked.
const reviewFields = (hotelId: string) => async (review: Review) => {
  const translated = review.isTranslatable && review.reviewUrl ? await translate(hotelId, review.reviewUrl) : null;
  const shown = translated ? { ...review, textDetails: translated } : review;

  return {
    rating: review.reviewScore / 2,
    title: shown.textDetails?.title?.trim(),
    body: formatLikes(shown),
    meta: [`${review.reviewScore}/10`, formatGuest(review.bookingDetails.customerType), review.bookingDetails.roomType?.name && formatRoom(review.bookingDetails.roomType.name), translated && 'Translated'].filter(Boolean).join(' · '),
  };
};

const toReviewTexts = (reviews: Review[]) => {
  const seen = new Set<string>();
  const texts: string[] = [];

  for (const review of reviews) {
    const text = formatReviewText(review);

    if (!text || seen.has(text)) continue;
    seen.add(text);
    texts.push(text);
  }

  return texts;
};

const getTravelerLabel = (value: string, filters: TravelerFilter[]) =>
  filters.find((filter) => filter.value === value)?.name || 'selected traveler type';

const parseLegacyCacheSuffix = (suffix: string): ReviewFilterState | null => {
  const parts = suffix.split('-').filter(Boolean);

  if (parts.length < 2) return null;
  const limit = parseInt(parts.pop()!, 10);

  if (!Number.isFinite(limit)) return null;
  const traveler = parts.shift();

  if (!traveler) return null;
  const travelerType = traveler === ALL_TRAVELERS_CACHE_TOKEN ? ALL_TRAVELERS : traveler;
  let searchText = '';
  let selectedTopicIds: number[] = [];
  const textIdx = parts.indexOf('text');
  const topicsIdx = parts.indexOf('topics');

  if (textIdx !== -1) {
    const end = topicsIdx > textIdx ? topicsIdx : parts.length;
    const raw = parts.slice(textIdx + 1, end).join('-');

    try { searchText = decodeURIComponent(raw); } catch { searchText = raw; }
  }

  if (topicsIdx !== -1) {
    selectedTopicIds = parts.slice(topicsIdx + 1)
      .map((n) => parseInt(n, 10))
      .filter(Number.isFinite);
  }

  return {
    travelerType,
    searchText,
    reviewLimit: normalizeReviewLimit(limit),
    selectedTopicIds: normalizeTopicIds(selectedTopicIds),
  };
};

const describeFilterState = (
  state: ReviewFilterState | undefined,
  travelerFilters: TravelerFilter[],
  topicFilters: TopicFilter[],
): string => {
  if (!state) return '';

  const traveler = state.travelerType
    ? getTravelerLabel(state.travelerType, travelerFilters)
    : 'All travelers';

  const parts = [traveler];

  if (state.searchText) parts.push(`"${state.searchText}"`);
  const ids = state.selectedTopicIds || [];

  if (ids.length === 1) {
    const name = topicFilters.find((t) => t.id === ids[0])?.name;

    if (name) parts.push(name);
  } else if (ids.length > 1) {
    parts.push(`${ids.length} topics`);
  }

  parts.push(`${state.reviewLimit}`);

  return parts.join(' · ');
};

const normalizeSearchText = (value: string) => value.trim();

const normalizeTopicIds = (ids: number[]) =>
  [...new Set(ids.filter((id) => Number.isFinite(id)))].sort((a, b) => a - b);

const cacheSuffix = ({ travelerType, searchText, selectedTopicIds }: ReviewFilterState) => {
  const traveler = travelerType || ALL_TRAVELERS_CACHE_TOKEN;
  const text = normalizeSearchText(searchText);
  const topics = normalizeTopicIds(selectedTopicIds);
  const parts = [traveler];

  if (text) parts.push(`text-${encodeURIComponent(text.toLowerCase()).slice(0, 80)}`);

  if (topics.length) parts.push(`topics-${topics.join('-')}`);

  return parts.join('-');
};

const normalizeReviewLimit = (limit: number) =>
  REVIEW_LIMIT_OPTIONS.includes(limit) ? limit : DEFAULT_REVIEW_LIMIT;

const cacheKeyFor = (hotelId: string, filterState: ReviewFilterState) =>
  `bk-reviews-v5-${hotelId}-${cacheSuffix(filterState)}-${normalizeReviewLimit(filterState.reviewLimit)}`;

const requestKeyFor = (filterState: ReviewFilterState) =>
  `${cacheSuffix(filterState)}-${normalizeReviewLimit(filterState.reviewLimit)}`;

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

const fetchRecentReviews = async (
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

const buildReviewFilters = (
  filterState: ReviewFilterState,
  filters: TravelerFilter[],
  topicFilters: TopicFilter[],
  onChange: (nextFilterState: ReviewFilterState) => void,
) => {
  const wrapper = el('div', 'ts-bp-filters');
  const travelerWrapper = el('label', 'ts-bp-filter ts-bp-filter--traveler');
  travelerWrapper.appendChild(el('span', 'ts-bp-filter-label', 'Traveler'));
  let travelerType = filterState.travelerType;
  let reviewLimit = normalizeReviewLimit(filterState.reviewLimit);

  // The traveler type is the one saved preference: search ranks by it too.
  travelerWrapper.appendChild(mountSelect({
    className: 'ts-bp-select',
    label: 'Traveler',
    value: travelerType,
    options: [
      { value: ALL_TRAVELERS, label: 'All travelers' },
      ...filters.map((filter) => ({ value: filter.value, label: filter.name, detail: filter.count ? addCommas(filter.count) : undefined })),
    ],
    onChange: (value) => {
      travelerType = value;
      setBookingTraveler(value);
      onChange(nextState());
    },
  }));
  wrapper.appendChild(travelerWrapper);

  const limitWrapper = el('label', 'ts-bp-filter ts-bp-filter--limit');
  limitWrapper.appendChild(el('span', 'ts-bp-filter-label', 'Reviews'));
  limitWrapper.appendChild(mountSelect({
    className: 'ts-bp-select',
    label: 'Reviews',
    value: String(reviewLimit),
    options: REVIEW_LIMIT_OPTIONS.map((limit) => ({ value: String(limit), label: String(limit) })),
    onChange: (value) => {
      reviewLimit = normalizeReviewLimit(parseInt(value, 10));
      onChange(nextState());
    },
  }));
  wrapper.appendChild(limitWrapper);

  const textWrapper = el('label', 'ts-bp-filter ts-bp-filter--text');
  textWrapper.appendChild(el('span', 'ts-bp-filter-label', 'Search reviews'));
  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'ts-bp-filter-input';
  input.placeholder = 'breakfast, noise, parking...';
  input.value = filterState.searchText;
  let textTimer: number | null = null;

  const nextState = (searchText = normalizeSearchText(input.value)): ReviewFilterState => ({
    travelerType,
    searchText,
    reviewLimit,
    selectedTopicIds: normalizeTopicIds(filterState.selectedTopicIds),
  });

  const runTextSearch = () => {
    const nextSearchText = normalizeSearchText(input.value);

    if (nextSearchText === filterState.searchText) return;
    onChange(nextState(nextSearchText));
  };

  input.addEventListener('input', () => {
    if (textTimer) window.clearTimeout(textTimer);
    textTimer = window.setTimeout(runTextSearch, TEXT_FILTER_DEBOUNCE_MS);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;

    if (textTimer) window.clearTimeout(textTimer);
    runTextSearch();
  });
  textWrapper.appendChild(input);
  wrapper.appendChild(textWrapper);

  const topicWrapper = el('div', 'ts-bp-topics');
  const topicLabel = el('div', 'ts-bp-filter-label', 'Topics');
  topicWrapper.appendChild(topicLabel);
  const topicList = el('div', 'ts-bp-topic-list');
  const selectedTopics = new Set(normalizeTopicIds(filterState.selectedTopicIds));

  for (const topic of topicFilters) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = selectedTopics.has(topic.id) ? 'ts-bp-topic is-selected' : 'ts-bp-topic';
    chip.textContent = topic.name;
    chip.setAttribute('aria-pressed', String(selectedTopics.has(topic.id)));
    chip.addEventListener('click', () => {
      const nextTopics = new Set(selectedTopics);

      if (nextTopics.has(topic.id)) nextTopics.delete(topic.id);
      else nextTopics.add(topic.id);
      onChange({ ...nextState(), selectedTopicIds: normalizeTopicIds([...nextTopics]) });
    });
    topicList.appendChild(chip);
  }

  topicWrapper.appendChild(topicList);
  wrapper.appendChild(topicWrapper);

  return wrapper;
};

// Booking measures the rooms table's offset for its sticky header and Reserve
// column only on load and resize; the panel growing above it leaves that stale,
// so the header sticks while the table is still in view, its row left blank.
const remeasureHost = new ResizeObserver(() => window.dispatchEvent(new Event('resize')));

const mountPanel = (panel: HTMLElement) => {
  const galleryMount = document.querySelector('.k2-hp--gallery-header #hotel_main_content')
    || document.querySelector('.k2-hp--gallery-header');

  const mount = galleryMount || document.querySelector('#js--hp-gallery-scorecard');

  if (!mount) return;
  panel.classList.toggle('ts-bp-wide', Boolean(galleryMount));
  const existing = document.querySelector('.ts-bp');

  if (existing?.parentElement === mount) existing.replaceWith(panel);
  else {
    existing?.remove();
    mount.appendChild(panel);
  }

  remeasureHost.disconnect();
  remeasureHost.observe(panel);
};

const renderLoadingPanel = (
  filterState: ReviewFilterState,
  filters: TravelerFilter[],
  topicFilters: TopicFilter[],
  onFilterChange: (nextFilterState: ReviewFilterState) => void,
) => {
  const panel = el('div', 'ts-bp ts-bp-loading');
  const head = el('div', 'ts-bp-head');
  const headLeft = el('div');
  const kicker = el('div', 'ts-bp-kicker');
  kicker.appendChild(el('span', 'ts-bp-dot'));
  kicker.appendChild(document.createTextNode('Recent reviews'));
  headLeft.appendChild(kicker);
  headLeft.appendChild(el('div', 'ts-bp-sub', 'Fetching newest reviews...'));
  head.appendChild(headLeft);
  head.appendChild(el('div', 'ts-bp-score', '--'));
  panel.appendChild(head);
  panel.appendChild(buildReviewFilters(filterState, filters, topicFilters, onFilterChange));
  mountPanel(panel);
};

const renderEmptyPanel = (
  filterState: ReviewFilterState,
  filters: TravelerFilter[],
  topicFilters: TopicFilter[],
  onFilterChange: (nextFilterState: ReviewFilterState) => void,
) => {
  const panel = el('div', 'ts-bp');
  const head = el('div', 'ts-bp-head');
  const headLeft = el('div');
  const kicker = el('div', 'ts-bp-kicker');
  kicker.appendChild(el('span', 'ts-bp-dot'));
  kicker.appendChild(document.createTextNode('Recent reviews'));
  headLeft.appendChild(kicker);
  headLeft.appendChild(el('div', 'ts-bp-sub', 'No matching reviews found'));
  head.appendChild(headLeft);
  head.appendChild(el('div', 'ts-bp-score', '--'));
  panel.appendChild(head);
  panel.appendChild(buildReviewFilters(filterState, filters, topicFilters, onFilterChange));
  mountPanel(panel);
};

// Checked at once — the hidden inputs usually come with the server's HTML — then
// every 500 ms until they render.
function waitForHotelData(callback: (data: HotelData) => void) {
  const check = () => {
    // SAFETY: both selectors only match <input> elements.
    const hotelIdInput = document.querySelector('input[name="hotel_id"]') as HTMLInputElement | null,
      destIdInput = document.querySelector('input[name="dest_id"]') as HTMLInputElement | null;

    if (!hotelIdInput?.value || !destIdInput?.value) return false;
    callback({
      hotelId: hotelIdInput.value,
      destId: destIdInput.value,
      hotelCountryCode: getHotelCountryCode(),
    });

    return true;
  };

  if (check()) return;
  let attempts = 0;

  const checkInterval = setInterval(() => {
    // Some layouts never render the hidden inputs — stop polling after 30s.
    if (check() || ++attempts >= 60) clearInterval(checkInterval);
  }, 500);
}

waitForHotelData(async (hotelData) => {
  let travelerFilters: TravelerFilter[] = FALLBACK_TRAVELER_FILTERS;
  let topicFilters: TopicFilter[] = FALLBACK_TOPIC_FILTERS;

  let currentFilterState: ReviewFilterState = {
    travelerType: await getBookingTraveler(),
    searchText: '',
    reviewLimit: DEFAULT_REVIEW_LIMIT,
    selectedTopicIds: [],
  };

  let renderId = 0;
  const reviewsByFilter = new Map<string, Promise<ReviewsPayload>>();

  const getReviews = (filterState = currentFilterState) => {
    const key = requestKeyFor(filterState);

    if (!reviewsByFilter.has(key)) {
      reviewsByFilter.set(key, fetchRecentReviews(hotelData, filterState));
    }

    return reviewsByFilter.get(key)!;
  };

  const render = async (filterState = currentFilterState) => {
    currentFilterState = {
      travelerType: filterState.travelerType,
      searchText: normalizeSearchText(filterState.searchText),
      reviewLimit: normalizeReviewLimit(filterState.reviewLimit),
      selectedTopicIds: normalizeTopicIds(filterState.selectedTopicIds),
    };
    const activeRenderId = ++renderId;
    renderLoadingPanel(currentFilterState, travelerFilters, topicFilters, render);

    try {
      const {
        reviews: allReviews,
        travelerFilters: fetchedTravelerFilters,
        topicFilters: fetchedTopicFilters,
      } = await getReviews(currentFilterState);

      if (activeRenderId !== renderId) return;

      if (fetchedTravelerFilters.length) travelerFilters = fetchedTravelerFilters;

      if (fetchedTopicFilters.length) topicFilters = fetchedTopicFilters;

      if (!allReviews.length) {
        renderEmptyPanel(currentFilterState, travelerFilters, topicFilters, render);

        return;
      }

      const overallPct = scoreOf(allReviews);
      const guestRows = groupBy(allReviews, (review) => review.bookingDetails.customerType, formatGuest);
      const roomRows = groupBy(allReviews, (review) => review.bookingDetails.roomType?.name, formatRoom);
      const reviewTexts = toReviewTexts(allReviews);

      const travelerLabel = currentFilterState.travelerType
        ? getTravelerLabel(currentFilterState.travelerType, travelerFilters).toLowerCase()
        : 'all travelers';

      const activeFilterLabel = currentFilterState.searchText
        ? `${travelerLabel} · "${currentFilterState.searchText}"`
        : travelerLabel;

      const topicLabel = currentFilterState.selectedTopicIds.length
        ? ` · ${currentFilterState.selectedTopicIds.length} topics`
        : '';

      const metaLabel = `${allReviews.length} reviews · ${activeFilterLabel}${topicLabel}`;

      const panel = el('div', 'ts-bp');

      const head = el('div', 'ts-bp-head');
      const headLeft = el('div');
      const kicker = el('div', 'ts-bp-kicker');
      kicker.appendChild(el('span', 'ts-bp-dot'));
      kicker.appendChild(document.createTextNode('Recent reviews'));
      headLeft.appendChild(kicker);
      const sub = el('div', 'ts-bp-sub', metaLabel);
      sub.title = `Last ${allReviews.length} reviews · newest first · ${activeFilterLabel}`;
      headLeft.appendChild(sub);

      // The same TrueScore the search page ranks this hotel by (and from the
      // same cached sample), whatever the panel's own filters.
      const trueScoreEl = el('div', 'ts-bp-truescore');
      headLeft.appendChild(trueScoreEl);
      const traveler = currentFilterState.travelerType;

      sampleFor({ id: hotelData.hotelId, country: hotelData.hotelCountryCode }, traveler).then((sample) => {
        const trueScore = trueScoreOf(sample);

        if (!trueScore) return;
        const figure = el('b', undefined, `${addCommas(trueScore.score)} (${Math.round(trueScore.nps)}%)`);
        figure.style.color = npsColor(trueScore.nps, 65);
        trueScoreEl.append('TrueScore ', figure);
        trueScoreEl.title = `As on the search page: the newest ${Math.min(SAMPLE, trueScore.total)} reviews from ${travelerName(traveler)}, share scoring 9+ minus share scoring 2 or less, weighted by their ${addCommas(trueScore.total)} reviews`;
      });
      const scoreEl = el('div', 'ts-bp-score', `${overallPct}%`);
      scoreEl.style.color = tier(overallPct).color;
      head.appendChild(headLeft);
      head.appendChild(scoreEl);
      panel.appendChild(head);
      panel.appendChild(buildReviewFilters(currentFilterState, travelerFilters, topicFilters, render));

      // A picked row's own Summary and Ask, under it: one at a time, across both sections.
      const rowSummary = el('div', 'ts-bp-row-summary');

      const renderSection = (
        label: string,
        rows: { label: string; count: number; pct: number; reviews: Review[] }[],
        context: (row: string) => string,
        offers?: Map<string, RoomOffer> | null,
      ) => {
        // One row only repeats the headline (a traveler filter leaves one guest type).
        if (rows.length < 2) return;
        const section = el('div', 'ts-bp-section');
        const sectionHead = el('div', 'ts-bp-section-head');
        sectionHead.appendChild(el('span', 'ts-bp-section-label', label));
        sectionHead.appendChild(el('span', 'ts-bp-rule'));
        sectionHead.appendChild(
          el('span', 'ts-bp-section-count', rows.reduce((acc, row) => acc + row.count, 0)),
        );
        section.appendChild(sectionHead);
        // As the search grids' best ratios: rows come most reviews first, and one
        // whose ratio beats every row above it trades volume for a better hit rate.
        let bestPct = -Infinity;

        for (const row of rows) {
          const rowTier = tier(row.pct);
          const rowEl = el('div', `ts-bp-row ${rowTier.cls}`);
          const fill = el('div', 'ts-bp-row-fill');
          fill.style.width = `${Math.max(2, Math.min(100, row.pct))}%`;
          rowEl.appendChild(fill);
          const labelEl = el('span', 'ts-bp-label', row.label);
          labelEl.title = row.label;
          rowEl.appendChild(labelEl);

          const offer = offers?.get(row.label.toLowerCase());

          if (offers) {
            rowEl.classList.add('has-offer');
            rowEl.classList.toggle('is-unavailable', !offer);
            rowEl.appendChild(offerEl(offer));
          }

          const pctEl = el('span', 'ts-bp-pct', `${row.pct}%`);
          pctEl.style.color = rowTier.color;

          if (row.pct > bestPct) {
            rowEl.classList.add('is-above');
            pctEl.title = 'Best ratio of every row with this many reviews or more';
            bestPct = row.pct;
          } else if (row.pct <= overallPct - FADE_BELOW) {
            // A point or two under the hotel is noise; this far under is not.
            rowEl.classList.add('is-below');
            pctEl.title = `Below this hotel's ${overallPct}%`;
          }

          rowEl.appendChild(pctEl);
          rowEl.appendChild(el('span', 'ts-bp-count', row.count));

          if (offer?.details) rowEl.appendChild(el('span', 'ts-bp-room-details', offer.details));
          section.appendChild(rowEl);

          const texts = toReviewTexts(row.reviews);

          if (texts.length < MIN_ROW_SUMMARY_REVIEWS) continue;
          rowEl.classList.add('is-pickable');
          rowEl.setAttribute('role', 'button');
          rowEl.setAttribute('aria-expanded', 'false');
          rowEl.tabIndex = 0;
          rowEl.title = `Summarize the ${row.label} reviews`;

          const pick = () => {
            const open = rowEl.classList.contains('is-picked');
            panel.querySelector('.ts-bp-row.is-picked')?.setAttribute('aria-expanded', 'false');
            panel.querySelector('.ts-bp-row.is-picked')?.classList.remove('is-picked');
            rowSummary.replaceChildren();
            rowSummary.remove();

            if (open) return;
            rowEl.classList.add('is-picked');
            rowEl.setAttribute('aria-expanded', 'true');
            rowEl.after(rowSummary);
            const wrapper = createIslandShell();
            rowSummary.appendChild(wrapper);
            buildSummarizeWidget({
              wrapper,
              cacheKey: `bk-summary-v2-${hotelData.hotelId}-${cacheSuffix(currentFilterState)}-${currentFilterState.reviewLimit}-${label}-${row.label}`.toLowerCase(),
              summaryPrompt: SUMMARY_PROMPT,
              context: context(row.label),
              fetchReviews: async () => texts,
              questionPlaceholder: `Ask about ${row.label}\u2026`,
              autoSummarize: true,
              renderQuote: quoteCards(() => row.reviews, formatReviewText, reviewFields(hotelData.hotelId)),
            });
          };

          rowEl.addEventListener('click', pick);
          rowEl.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            pick();
          });
        }

        panel.appendChild(section);
      };

      renderSection('By guest', guestRows, (guest) => `Every review here is from one kind of guest: ${guest}.`);
      renderSection('By room', roomRows, (room) => `Every review here is from guests who stayed in one room type: ${room}.`, readRoomOffers());

      if (reviewTexts.length >= MIN_REVIEWS_PER_GROUP) {
        const summaryWrapper = createIslandShell();

        buildSummarizeWidget({
          wrapper: summaryWrapper,
          cacheKey: `bk-summary-v2-${hotelData.hotelId}-${cacheSuffix(currentFilterState)}-${currentFilterState.reviewLimit}`,
          summaryPrompt: SUMMARY_PROMPT,
          questionPlaceholder: 'Ask about this hotel\u2026',
          questionPrompt: 'Answer this question using ONLY evidence from the hotel reviews below. Quote or paraphrase the most concrete details about the stay. If reviewers disagree, surface the tension. Be direct and practical.',
          fetchReviews: async () => toReviewTexts((await getReviews(currentFilterState)).reviews),
          renderQuote: quoteCards(() => allReviews, formatReviewText, reviewFields(hotelData.hotelId)),
          cacheMeta: { filterState: currentFilterState },
          alternates: {
            prefix: `bk-summary-v2-${hotelData.hotelId}-`,
            decode: (entry) => {
              // SAFETY: entries under this prefix carry the cacheMeta set above, so meta
              // holds the summary's ReviewFilterState; older entries have none.
              const fromMeta = entry.meta?.filterState as ReviewFilterState | undefined;

              const filterState = fromMeta || parseLegacyCacheSuffix(
                entry.key.slice(`bk-summary-v2-${hotelData.hotelId}-`.length),
              );

              if (!filterState) return null;
              const label = describeFilterState(filterState, travelerFilters, topicFilters);

              if (!label) return null;

              return { label, onSelect: () => render(filterState) };
            },
          },
        });

        panel.appendChild(summaryWrapper);
      }

      mountPanel(panel);
    } catch (error) {
      console.error('Error:', error);
    }
  };

  render();
  // The panel mounts as soon as the hotel is known, loading or not.
  expectMount('pdp-panel', '.ts-bp');
});
