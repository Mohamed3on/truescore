import { cardFields, cardRatingEl, getRatingPercentages, gridCards, parseFilteredReview, parsePopover, popoverUrl, ratingCount, RESULT_ITEMS, shareScore } from '../../shared/amazon';
import { createThrottledFetcher } from '../../shared/throttled-fetch';
import { loadPage } from '../page';
import type { McpItem, McpListEntry, McpReview, McpSite } from '../types';

type Facts = NonNullable<McpItem['facts']>;

// The storefronts the extension's manifest runs on.
const STORE = /^www\.amazon\.(com|co\.uk|de|fr|it|es|ca|in|eg|cn|com\.mx|co\.jp|com\.br|com\.au)$/;

// As the product script reads it from the location.
const asinOf = (url: URL) => url.pathname.match(/(?<=\/(dp|product)\/)([A-Z0-9]+)/)?.[0];

const text = (el: Element | null | undefined) => el?.textContent?.trim().replace(/\s+/g, ' ') ?? '';

// The rating popover a search card's stars open; the product page's histogram
// where the page came without one (Amazon's bot check answers some product
// pages with a "continue shopping" stub).
const fetchPopover = async (origin: string, asin: string, get: (url: string) => Promise<Response> = fetch) => {
  const res = await get(new URL(popoverUrl(asin), origin).href);

  if (!res.ok) throw new Error(`Amazon answered ${res.status} for the rating popover`);

  return parsePopover(await res.text());
};

// Every star row's share, 5★ first: the product page's progress bars, or its
// newer per-row links.
const starShares = () => {
  const bars = [...document.querySelectorAll('[role="progressbar"][aria-valuenow]')].map((el) => parseInt(el.getAttribute('aria-valuenow')!, 10));

  if (bars.length === 5) return bars;

  const rows = ['five_star', 'four_star', 'three_star', 'two_star', 'one_star']
    .map((star) => document.querySelector(`a[href*="filterByStar=${star}"][aria-label]`)?.getAttribute('aria-label')?.match(/(\d+)\s*%/)?.[1]);

  return rows.every(Boolean) ? rows.map(Number) : null;
};

// Amazon's own AI read of the reviews: its "Customers say" paragraph, and each
// aspect it names with the sentiment and mentions behind it.
const insightFacts = (): Facts => {
  const facts: Facts = {};
  const summary = text(document.querySelector('[data-testid="overall-summary"] [data-testid]:not([data-testid="overall-summary"])') ?? document.querySelector('[data-testid="overall-summary"]'));

  if (summary) facts['Amazon AI summary'] = summary;
  const blurbs = [...document.querySelectorAll('[data-testid="aspect-summary"]')].map(text);

  // Each aspect's button reads "Positive aspect, quality, 28987 mentions"; its panel's blurb follows in the same order.
  for (const [i, labelEl] of [...document.querySelectorAll('[data-testid="aspect-label"]')].entries()) {
    const [, sentiment, label, mentions] = labelEl.closest('button')?.getAttribute('aria-label')?.match(/^(\w+) aspect, (.+), (\d+) mentions$/) ?? [];

    facts[`Aspect: ${label ?? text(labelEl)}`] = [sentiment?.toLowerCase(), mentions && `${Number(mentions).toLocaleString('en')} mentions`, blurbs[i]].filter(Boolean).join(' · ');
  }

  return facts;
};

const reviewOf = (r: ReturnType<typeof parseFilteredReview>): McpReview => {
  const f = cardFields(r);

  return { rating: f.rating, title: f.title || undefined, text: f.body, meta: f.meta || undefined };
};

const amazon: McpSite = {
  name: 'Amazon',
  matches: (url) => STORE.test(url.hostname),
  isList: (url) => !asinOf(url),
  item: async (url) => {
    const asin = asinOf(url);

    if (!asin) throw new Error('No ASIN in that Amazon link');

    const loaded = await loadPage(url.href).then(() => true, (e: Error) => {
      // A product the store doesn't sell isn't one without ratings.
      if (e.message.includes('answered 404')) throw new Error(`${url.hostname} has no product ${asin}`);

      return false;
    });

    const link = loaded ? document.getElementById('acrCustomerReviewLink') : null;
    let total = link ? ratingCount(link.textContent!) : null;
    let { fiveStars, oneStars } = loaded ? getRatingPercentages() : { fiveStars: 0, oneStars: 0 };
    let stars = loaded ? starShares() : null;

    // A page without its histogram (Amazon's bot-check stub): the product script
    // would read it off the first review page, which needs sign-in; the rating
    // popover carries the same histogram and count.
    if (!total || !(fiveStars || oneStars)) {
      const p = await fetchPopover(url.origin, asin);
      ({ fiveStars, oneStars } = p);
      total = p.totalReviews;
      stars = null;
    }

    if (!total) throw new Error('That Amazon product has no ratings');
    const seen = new Set<string>();

    const reviews = !loaded ? [] : [...document.querySelectorAll('[data-hook="review"]')].flatMap((el) => {
      const r = parseFilteredReview(el);

      if (!r.body || seen.has(r.id)) return [];
      seen.add(r.id);

      return [reviewOf(r)];
    });

    return {
      site: 'Amazon',
      url: url.href,
      name: loaded ? text(document.getElementById('productTitle')) || undefined : undefined,
      truescore: shareScore(fiveStars, oneStars, total),
      positivePct: fiveStars - oneStars,
      reviewCount: total,
      reviews,
      reviewsNote: `The product page's top reviews (${reviews.length} of ${total}), as Amazon ranks them. The extension also reads the newest 100 through Amazon's review pages for its recent-positive gauge, adjusted score, variant ranking and keyword search; those pages need sign-in, so the server can't.`,
      facts: {
        ...(stars && { 'Star shares, 5★ to 1★ (%)': stars.join(' / ') }),
        ...(loaded && insightFacts()),
      },
    };
  },
  list: async (url) => {
    await loadPage(url.href);
    // The grid's popover calls, a browser's six at a time.
    const throttled = createThrottledFetcher(6);
    const cards = [...gridCards(document.querySelectorAll(RESULT_ITEMS), cardRatingEl)].filter((c) => !c.duplicate);

    const items = await Promise.all(cards.map(async ({ item, asin, ratingEl }): Promise<McpListEntry> => {
      const entry = { name: item.querySelector('h2[aria-label]')?.getAttribute('aria-label') || text(item.querySelector('h2')), url: new URL(`/dp/${asin}`, url).href };
      const p = ratingEl ? await fetchPopover(url.origin, asin, (u) => throttled(u)).catch(() => null) : null;

      if (!p) return { ...entry, truescore: null, positivePct: null, reviewCount: 0 };

      return { ...entry, truescore: shareScore(p.fiveStars, p.oneStars, p.totalReviews) || 0, positivePct: p.fiveStars - p.oneStars, reviewCount: p.totalReviews };
    }));

    return { site: 'Amazon', url: url.href, items: items.sort((a, b) => (b.truescore ?? -Infinity) - (a.truescore ?? -Infinity)) };
  },
};

export const AMAZON_SITES: McpSite[] = [amazon];
