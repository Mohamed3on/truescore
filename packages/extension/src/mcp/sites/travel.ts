import { airbnbStats, statsFromApi, statsFromPage } from '../../shared/airbnb-stats';
import { BOOKING_TRAVELERS, getBookingTraveler, hotelFromLink, sampleFor, travelerName, trueScoreOf, type Hotel } from '../../shared/booking-reviews';
import { DEFAULT_REVIEW_LIMIT, fetchRecentReviews, formatGuest, formatLikes, formatRoom, groupBy, scoreOf, type Review } from '../../shared/booking-hotel-reviews';
import { localSearch, orSearch, queryTerms, ratingStats } from '../../shared/review-search';
import { addCommas } from '../../shared/utils';
import { AIRBNB_SEARCH_MAX, fetchAirbnbReviewSample, fetchAllAirbnbReviews, sampleText, searchAirbnbReviews, type AirbnbSampleReview } from '../../sites/airbnb-reviews';
import { listingId, type SearchListing } from '../../sites/airbnb-search-extra';
import { netScore } from '@truescore/gmaps-shared';
import { loadPage } from '../page';
import { scoreFields, type McpItem, type McpReview, type McpSearch, type McpSite } from '../types';

interface HappyDomApi { setURL: (url: string) => void }

// The page's address without its HTML, for code that fetches relative to it.
// SAFETY: the worker registers happy-dom's window on the global, which carries its happyDOM API.
const setPageUrl = (url: string) => (globalThis as typeof globalThis & { happyDOM: HappyDomApi }).happyDOM.setURL(url);

const byScore = <T extends { truescore: number | null }>(items: T[]) => items.sort((a, b) => (b.truescore ?? -Infinity) - (a.truescore ?? -Infinity));

// At most `limit` reads at once, in order.
const mapLimited = async <T, R>(items: T[], limit: number, read: (t: T) => Promise<R>) => {
  const out: R[] = [];

  for (let i = 0; i < items.length; i += limit) out.push(...await Promise.all(items.slice(i, i + limit).map(read)));

  return out;
};

const scoreLine = (s: { score: number; nps: number; total: number }) => `${addCommas(s.score)} · ${Math.round(s.nps)}% net loved · ${addCommas(s.total)} reviews`;

// ---- Booking.com ----
// Booking's pages answer anything but a browser with an AWS WAF challenge; its
// GraphQL doesn't, so a hotel's id comes from its link or from Booking's own
// autocomplete and search.

const BOOKING_ORIGIN = 'https://www.booking.com';

const BOOKING_SEARCH = `query Search($input: SearchQueryInput!) {
  searchQueries { search(input: $input) { ... on SearchQueryOutput {
    results { basicPropertyData { id pageName ufi location { countryCode } } displayName { text } }
  } } }
}`;

interface BookingProperty { basicPropertyData: { id: number; pageName: string; ufi?: number; location: { countryCode: string } }; displayName?: { text?: string } }

// SearchQueryInput, as far as a search URL sets it.
interface BookingSearchInput {
  location: { searchString: string; destId?: number; destType?: string };
  dates?: { checkin: string; checkout: string };
  nbRooms: number;
  nbAdults: number;
  nbChildren: number;
  childrenAges?: number[];
  filters?: { selectedFilters: string };
  sorters?: { selectedSorter: string | null; referenceGeoId: null; tripTypeIntentId: null };
  pagination: { rowsPerPage: number; offset: number };
}

const bookingQuery = async (operationName: string, query: string, input: BookingSearchInput | { prefixQuery: string; nbSuggestions: number }) => {
  const res = await fetch('/dml/graphql?', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ operationName, variables: { input }, query }),
  });

  if (!res.ok) throw new Error(`Booking answered ${res.status} for its ${operationName}`);

  return (await res.json())?.data;
};

// SAFETY: the query selects exactly these fields; a missing list reads as none.
const bookingSearch = async (input: BookingSearchInput) => ((await bookingQuery('Search', BOOKING_SEARCH, input))?.searchQueries?.search?.results ?? []) as BookingProperty[];

const BOOKING_AUTOCOMPLETE = `query AutoComplete($input: AutoCompleteRequestInput!) {
  autoCompleteSuggestions(input: $input) { results { destination { countryCode destId destType } } }
}`;

interface BookingSuggestion { destination: { countryCode: string; destId: string; destType: string } }

// The search box's suggestions for some words: hotels, cities, landmarks.
// SAFETY: the query selects exactly these fields; a missing list reads as none.
const bookingSuggestions = async (words: string) => ((await bookingQuery('AutoComplete', BOOKING_AUTOCOMPLETE, { prefixQuery: words, nbSuggestions: 10 }))?.autoCompleteSuggestions?.results ?? []) as BookingSuggestion[];

// A hotel's TrueScore for a traveler type. A failed page fails the sample and
// sampleFor forgets it, so one retry stands in for the grid's backoff.
const bookingScore = async (hotel: Hotel, traveler: string) => trueScoreOf((await sampleFor(hotel, traveler)) ?? (await sampleFor(hotel, traveler)));

interface BookingHotel extends Hotel { ufi: string; name?: string }

// The hotel a /hotel/<cc>/<slug>.html URL names: its id from a search card's
// link, else the hotel the search box suggests for the slug's words whose page
// name is the slug. A free-text search won't do: Booking reads "the savoy" as
// London from some IPs and lists its popular hotels.
const bookingHotel = async (url: URL): Promise<BookingHotel> => {
  const fromLink = hotelFromLink(url.href);
  const ufi = url.searchParams.get('dest_id') ?? '0';

  if (fromLink) return { ...fromLink, ufi };
  const [, country, slug] = url.pathname.match(/\/hotel\/([a-z]{2})\/([^/.]+)/) ?? [];

  if (!country || !slug) throw new Error('Not a Booking.com hotel URL');

  const hotels = (await bookingSuggestions(slug.replace(/-/g, ' '))).filter((s) => s.destination.destType === 'HOTEL' && s.destination.countryCode === country);
  // A hotel's own search lists it first, with its page name.
  const firsts = await Promise.all(hotels.map(async (s) => (await bookingSearch({ location: { searchString: '', destId: Number(s.destination.destId), destType: 'HOTEL' }, nbRooms: 1, nbAdults: 2, nbChildren: 0, pagination: { rowsPerPage: 1, offset: 0 } }))[0]));
  const found = firsts.find((p) => p?.basicPropertyData.pageName === slug);

  if (!found) throw new Error(`Booking's search doesn't find the hotel ${slug}`);

  return { id: String(found.basicPropertyData.id), country, ufi: String(found.basicPropertyData.ufi ?? 0), name: found.displayName?.text };
};

const bookingReview = (r: Review): McpReview => ({
  rating: r.reviewScore / 2,
  title: r.textDetails?.title?.trim() || undefined,
  text: formatLikes(r) || undefined,
  meta: [`${r.reviewScore}/10`, formatGuest(r.bookingDetails.customerType), r.bookingDetails.roomType?.name && formatRoom(r.bookingDetails.roomType.name)].filter(Boolean).join(' · '),
  date: r.bookingDetails.checkoutDate ?? undefined,
});

// The newest reviews from the extension's traveler type, as the hotel panel reads them.
const bookingPanel = (hotel: BookingHotel, travelerType: string, searchText = '') =>
  fetchRecentReviews({ hotelId: hotel.id, destId: hotel.ufi, hotelCountryCode: hotel.country }, { travelerType, searchText, reviewLimit: DEFAULT_REVIEW_LIMIT, selectedTopicIds: [] });

const booking: McpSite = {
  name: 'Booking.com',
  matches: (url) => /(^|\.)booking\.com$/.test(url.hostname) && /^\/(hotel|searchresults)/.test(url.pathname),
  isList: (url) => url.pathname.startsWith('/searchresults'),
  item: async (url) => {
    setPageUrl(url.href);
    const hotel = await bookingHotel(url);
    const traveler = await getBookingTraveler();
    // Every traveler type the extension offers, its default first: the headline, then the rest as facts.
    const types = [traveler, ...['', ...BOOKING_TRAVELERS.map((t) => t.value)].filter((v) => v !== traveler)];
    const [scores, panel] = await Promise.all([Promise.all(types.map((t) => bookingScore(hotel, t))), bookingPanel(hotel, traveler)]);
    const [headline] = scores;

    if (!headline) throw new Error(`No Booking reviews from ${travelerName(traveler)} for this hotel`);
    const facts: NonNullable<McpItem['facts']> = { 'Traveler type': travelerName(traveler) };

    types.slice(1).forEach((t, i) => {
      const s = scores[i + 1];

      facts[`TrueScore · ${travelerName(t)}`] = s ? scoreLine(s) : null;
    });
    const { reviews, topicFilters } = panel;

    if (reviews.length) {
      facts[`Recent reviews · ${travelerName(traveler)}`] = `${scoreOf(reviews)}% net loved (9+ minus 2 or less) of the newest ${reviews.length}`;

      for (const [section, rows] of [['By guest', groupBy(reviews, (r) => r.bookingDetails.customerType, formatGuest)], ['By room', groupBy(reviews, (r) => r.bookingDetails.roomType?.name, formatRoom)]] as const) {
        // One row only repeats the headline, so the panel shows none.
        if (rows.length >= 2) for (const row of rows) facts[`${section} · ${row.label}`] = `${row.pct}% · ${row.count} reviews`;
      }
    }

    facts['Review topics'] = topicFilters.map((t) => t.name).join(', ');

    return {
      site: 'Booking.com',
      url: url.href,
      name: hotel.name,
      truescore: headline.score,
      positivePct: Math.round(headline.nps),
      reviewCount: headline.total,
      reviews: reviews.map(bookingReview),
      reviewsNote: `The newest ${reviews.length} reviews from ${travelerName(traveler)}, newest first. Ratings are Booking's 10-point score halved; TrueScore counts 9+ as loved and 2 or less as hated.`,
      facts,
    };
  },
  // Booking's own review search, as the hotel panel's search box runs it: the
  // newest 500 matches from the traveler type.
  search: async (url, query): Promise<McpSearch> => {
    setPageUrl(url.href);
    const hotel = await bookingHotel(url);
    const { reviews } = await bookingPanel(hotel, await getBookingTraveler(), query.trim());
    const s = trueScoreOf({ loved: reviews.filter((r) => r.reviewScore >= 9).length, hated: reviews.filter((r) => r.reviewScore <= 2).length, n: reviews.length, count: reviews.length });

    return { query, matches: reviews.length, ...scoreFields(s), reviews: reviews.map(bookingReview) };
  },
  // A search's first page of 25, as the extension's grid scores them when it loads.
  list: async (url) => {
    setPageUrl(url.href);
    const p = url.searchParams;
    const num = (key: string, fallback: number) => Number(p.get(key) ?? fallback);
    const destId = p.get('dest_id');
    const checkin = p.get('checkin');
    const checkout = p.get('checkout');

    const found = await bookingSearch({
      location: { searchString: p.get('ss') ?? '', ...(destId && { destId: Number(destId), destType: (p.get('dest_type') ?? 'city').toUpperCase() }) },
      ...(checkin && checkout && { dates: { checkin, checkout } }),
      nbRooms: num('no_rooms', 1),
      nbAdults: num('group_adults', 2),
      nbChildren: num('group_children', 0),
      childrenAges: p.getAll('age').map(Number),
      filters: { selectedFilters: p.get('nflt') ?? '' },
      sorters: { selectedSorter: p.get('order'), referenceGeoId: null, tripTypeIntentId: null },
      pagination: { rowsPerPage: 25, offset: num('offset', 0) },
    });

    const traveler = await getBookingTraveler();

    const items = await Promise.all(found.map(async ({ basicPropertyData: b, displayName }) => {
      const s = await bookingScore({ id: String(b.id), country: b.location.countryCode }, traveler);

      return { name: displayName?.text ?? b.pageName, url: `${BOOKING_ORIGIN}/hotel/${b.location.countryCode}/${b.pageName}.html`, ...scoreFields(s), reviewCount: s?.total ?? 0 };
    }));

    return { site: 'Booking.com', url: url.href, items: byScore(items), note: `Scored from up to the newest 500 reviews by ${travelerName(traveler)}.` };
  },
};

// ---- Airbnb ----

const AIRBNB_HOST = /^www\.airbnb\.(com|co\.uk|ie|de|at|ch|fr|be|nl|es|it|pt|ca|com\.au)$/;
const roomId = (url: URL) => url.pathname.match(/^\/rooms\/(\d+)/)?.[1];

const airbnbReview = (r: AirbnbSampleReview): McpReview => ({ rating: r.rating, text: r.text, meta: r.meta, date: r.date });

const deferredState = () => document.getElementById('data-deferred-state-0')?.textContent || 'null';

const airbnbItemStats = async (url: URL) => {
  const id = roomId(url);

  if (!id) throw new Error('Not an Airbnb listing URL');
  await loadPage(url.href);
  const stats = airbnbStats(deferredState());

  if (!stats) throw new Error('This Airbnb listing has no star ratings to score');

  return { id, stats };
};

const airbnb: McpSite = {
  name: 'Airbnb',
  matches: (url) => AIRBNB_HOST.test(url.hostname) && (!!roomId(url) || /^\/s\/.+\/homes/.test(url.pathname)),
  isList: (url) => url.pathname.startsWith('/s/'),
  item: async (url) => {
    const { id, stats } = await airbnbItemStats(url);
    const sample = await fetchAirbnbReviewSample(id);

    return {
      site: 'Airbnb',
      url: url.href,
      name: document.title.replace(/ - [^-]+ - Airbnb$/, '').trim() || undefined,
      truescore: stats.score,
      positivePct: Math.round(stats.nps),
      reviewCount: stats.count,
      reviews: sample.reviews.map(airbnbReview),
      reviewsNote: `Airbnb's 50 lowest-rated and 50 most relevant reviews (${sample.reviews.length} written, ${sample.lowRated} below five stars) of ${addCommas(stats.count)}, as the extension's summary reads them.`,
      facts: { '5★ reviews': stats.five, '1★ reviews': stats.one },
    };
  },
  // The listing's search box: every review (to 2,000) searched here, translations
  // and the guest's own words both; past that, Airbnb's own search per OR term.
  search: async (url, query): Promise<McpSearch> => {
    const { id, stats } = await airbnbItemStats(url);
    const terms = queryTerms(query);
    let matches: AirbnbSampleReview[];
    let total: number;

    if (stats.count > AIRBNB_SEARCH_MAX) {
      ({ matches, total } = await orSearch((term) => searchAirbnbReviews(id, term), { text: sampleText, date: (r) => r.date || '' })(terms));
    } else {
      matches = localSearch(await fetchAllAirbnbReviews(id, stats.count), (r) => ({ rating: r.rating, body: [r.text, r.original].filter(Boolean).join(' '), meta: r.meta }))(terms);
      total = matches.length;
    }

    const { nps, rated } = ratingStats(matches.map((r) => r.rating));
    const five = matches.filter((r) => r.rating === 5).length;
    const one = matches.filter((r) => r.rating === 1).length;

    return { query, matches: total, truescore: rated ? netScore(five - one, rated) : null, positivePct: rated ? Math.round(nps) : null, reviews: matches.map(airbnbReview) };
  },
  // The page's own results (Airbnb's 18), each scored off its listing, a few at
  // a time: the box serves production, and Airbnb flags an IP after a burst.
  list: async (url) => {
    await loadPage(url.href);
    // SAFETY: Airbnb's deferred state lists its query cache as [query key, data] pairs; another shape throws and fails the read.
    const entries = JSON.parse(deferredState()).niobeClientData as [string, { data?: { presentation?: { staysSearch?: { results?: { searchResults?: SearchListing[] } } } } }][];
    const results = entries.find(([key]) => key.startsWith('StaysSearch:'))?.[1].data?.presentation?.staysSearch?.results?.searchResults ?? [];

    const listings = results.flatMap((l) => {
      const id = listingId(l);

      return id ? [{ id, name: l.title || l.subtitle || id }] : [];
    });

    const items = await mapLimited(listings, 4, async ({ id, name }) => {
      const s = await (async () => {
        const api = await statsFromApi(id).catch(() => undefined);

        return api !== undefined ? api : statsFromPage(id);
      })().catch(() => null);

      return { name, url: new URL(`/rooms/${id}`, url).href, ...scoreFields(s), reviewCount: s?.count ?? 0 };
    });

    return { site: 'Airbnb', url: url.href, items: byScore(items), note: listings.length ? `The page's own ${listings.length} results; the extension also loads further pages (to 270) as you browse.` : undefined };
  },
};

export const TRAVEL_SITES: McpSite[] = [booking, airbnb];
