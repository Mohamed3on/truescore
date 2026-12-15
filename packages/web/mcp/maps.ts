import { displayScore, histogramTotal, isTrusted, overallPctFromHistogram, type Chip, type HighlightEvent, type HighlightsRequest, type LookupEvent, type LookupRequest, type Review, type SearchEvent, type SearchRequest, type SearchResult, type Summary } from '@truescore/gmaps-shared';
import { cache } from '../cache';
import { resolvePlace } from '../resolve';

// Google Maps for the MCP tools: the server's own routes do the work, called
// over loopback, so a place reads exactly as the web app and extension read it
// (cache, revalidation, throttle guards and all). The reviews come from the
// cache entry the lookup leaves.

export const isMapsUrl = (url: URL) =>
  /^(www\.|maps\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(url.hostname) && (url.pathname.startsWith('/maps') || url.hostname.startsWith('maps.')) ||
  url.hostname === 'maps.app.goo.gl' ||
  (url.hostname === 'goo.gl' && url.pathname.startsWith('/maps'));

const BASE = `http://127.0.0.1:${process.env.PORT || 3000}`;

type StreamError = { type: 'error'; error: string };

const isStreamError = (e: { type: string }): e is StreamError => e.type === 'error';

// Every event of one of the server's NDJSON routes.
async function events<E extends { type: string }>(path: string, body: LookupRequest | HighlightsRequest | SearchRequest): Promise<E[]> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-truescore-key': process.env.TRUESCORE_PASSWORD ?? '' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);

  // SAFETY: each of these routes streams one JSON event of its union, or an error event, per line.
  const all = (await res.text()).split('\n').filter(Boolean).map((line) => JSON.parse(line) as E | StreamError);
  const failed = all.find(isStreamError);

  if (failed) throw new Error(failed.error);

  return all.filter((e): e is E => !isStreamError(e));
}

const dateOf = (ts: number | null) => ts ? new Date(ts > 1e14 ? ts / 1000 : ts).toISOString().slice(0, 10) : undefined;

// A review as the extension lists it: an untrusted author's is marked, and left out of the TrueScore.
const reviewOf = (r: Review) => ({
  rating: r.stars,
  text: r.text || undefined,
  date: dateOf(r.timestamp),
  meta: isTrusted(r.reviewerReviewCount) ? undefined : `untrusted · ${r.reviewerReviewCount} reviews`,
});

const summaryOf = (s: Summary | undefined) => s && {
  verdict: s.verdict,
  points: s.highlights.map((h) => `${h.sentiment === 'positive' ? '▲' : h.sentiment === 'negative' ? '▼' : '●'} ${h.text}`),
  valueForMoney: s.valueForMoney,
  dishes: s.items,
};

export async function mapsItem(url: string) {
  const place = await resolvePlace(url);
  await events<LookupEvent>('/api/lookup', { url: place.resolvedUrl });
  const entry = cache.get(place.featureId);

  if (!entry?.score) throw new Error(`Google didn't return reviews for ${place.name || 'that place'} — try again in a minute`);
  const { score, histogram, meta } = entry;
  const shown = displayScore({ score, histogram, googleReviewCount: meta?.googleReviewCount, removedReviews: meta?.removedReviews });

  return {
    site: 'Google Maps',
    url: entry.resolvedUrl ?? place.resolvedUrl,
    name: entry.name || meta?.canonicalName,
    // The headline: net 5★-over-1★ share of trusted reviewers, damped by Google's removal notice.
    truescore: shown.pct,
    positivePct: shown.pct,
    reviewCount: histogram ? histogramTotal(histogram) : meta?.googleReviewCount ?? score.totalReviews,
    stars: histogram ? [...histogram].reverse() : undefined,
    facts: {
      'TrueScore before removal penalty': shown.rawPct,
      'Trusted reviews scored': score.trustedReviews,
      'Reviews read': score.totalReviews,
      'Most relevant sort': `${score.relevant.scorePct}% over ${score.relevant.trustedReviews} trusted`,
      'Newest sort': `${score.newest.scorePct}% over ${score.newest.trustedReviews} trusted`,
      'All-reviews share (histogram)': histogram ? overallPctFromHistogram(histogram) : null,
      'Google rating': meta?.googleRating ?? null,
      'Reviews removed by Google (estimate)': shown.removedCount || null,
      Category: meta?.category ?? null,
      Address: meta?.address ?? null,
      'Price range': meta?.priceRange ?? null,
    },
    summary: summaryOf(entry.summary),
    reviews: score.reviews.map(reviewOf),
    reviewsNote: 'Google returns the most relevant and the newest reviews; reviews by authors with fewer than 3 reviews are marked untrusted and don\'t count.',
  };
}

const chipOf = (c: Chip) => ({
  topic: c.label,
  mentions: c.count,
  truescore: c.score?.scorePct ?? null,
  trustedReviews: c.score?.trustedReviews ?? null,
  praise: c.stance?.praise ?? null,
  complain: c.stance?.complain ?? null,
});

// The place's topic chips, each re-scored over the reviews under it.
export async function mapsTopics(url: string) {
  const place = await resolvePlace(url);

  if (!cache.get(place.featureId)?.score) await events<LookupEvent>('/api/lookup', { url: place.resolvedUrl });
  const evts = await events<HighlightEvent>('/api/highlights', { featureId: place.featureId, wait: true });
  const chips = evts.flatMap((e) => e.type === 'chip' ? [e.highlight] : []);
  const cached = cache.get(place.featureId)?.highlights ?? [];

  return { name: place.name, topics: (chips.length ? chips : cached).map(chipOf).sort((a, b) => b.mentions - a.mentions) };
}

// A search of every review mentioning the query, as the web app's search runs it.
export async function mapsSearch(url: string, query: string) {
  const place = await resolvePlace(url);

  const result = (await events<SearchEvent>('/api/search', { featureId: place.featureId, query }))
    .flatMap((e): SearchResult[] => e.type === 'search' ? [e.result] : [])[0];

  if (!result) throw new Error('The search returned nothing');

  return {
    query,
    matches: result.totalReviews,
    truescore: result.scorePct,
    positivePct: result.scorePct,
    trustedReviews: result.trustedReviews,
    praise: result.stance?.praise ?? null,
    complain: result.stance?.complain ?? null,
    reviews: result.reviews.map(reviewOf),
  };
}
