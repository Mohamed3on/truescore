// Amazon's page readers, shared by the product and search content scripts and
// the MCP server's reading of the same pages.
import { netScore } from '@truescore/gmaps-shared';
import { type SearchReviewFields } from './review-search';

// The score of a histogram: netScore over the 5★-minus-1★ share of every rating.
export const shareScore = (fiveStars: number, oneStars: number, total: number) =>
  netScore(Math.round(total * ((fiveStars - oneStars) / 100)), total);

// The product page's rating count ("(2,370)", "2.370", "2 370", "2.3K").
// Grouping separator varies by locale (en "2,370", de "2.370", fr "2 370"),
// so strip everything non-digit; only K-abbreviated counts carry a decimal.
export const ratingCount = (text: string) => {
  const countText = text.match(/\d[\d.,   ]*[Kk]?/)?.[0]?.trim();

  if (!countText) return null;

  return /[Kk]$/.test(countText)
    ? Math.round(parseFloat(countText.slice(0, -1).replace(',', '.')) * 1000)
    : parseInt(countText.replace(/\D/g, ''), 10);
};

export const getRatingPercentages = (root: Document | HTMLElement = document) => {
  const nodes = root.querySelectorAll('[role="progressbar"][aria-valuenow]');

  const values = Array.from(nodes)
    .map((el) => parseInt(el.getAttribute('aria-valuenow')!.replace('%', ''), 10))
    .filter((n) => Number.isFinite(n));

  if (values.length >= 2) return { fiveStars: values[0], oneStars: values[values.length - 1] };

  // Amazon's newer histogram: one link per star row, its share in the aria-label
  // ("5 stars represent 81% of ratings"), with no progressbar role.
  const share = (star: string) =>
    parseInt(root.querySelector(`a[href*="filterByStar=${star}"][aria-label]`)?.getAttribute('aria-label')?.match(/(\d+)\s*%/)?.[1] ?? '0', 10);

  return { fiveStars: share('five_star'), oneStars: share('one_star') };
};

// Amazon separates variation attributes with an <i class="a-icon-text-separator"> element
// (e.g. "Size: L | Colour: White / Black"). Serialize the strip to clean text, using a
// private delimiter between attributes so each "Dimension: value" pair stays whole.
export const VAR_SEP = '•';

export const cleanFormat = (text: string) => text
  .replaceAll(' Name:', ':')          // some locales label dimensions "Size Name:" etc.
  .replace(/\s*[•│]\s*/g, VAR_SEP)  // one delimiter (the review pages' JSON has │), no whitespace hugging it
  .replace(/\s+/g, ' ')
  .trim();

const cleanFormatStrip = (el: Element) => {
  let out = '';

  for (const node of el.childNodes) {
    out += node.nodeType === Node.TEXT_NODE ? node.textContent ?? '' : VAR_SEP;
  }

  return cleanFormat(out);
};

// A review's text in the shopper's language, when Amazon translated it.
export type Shown = { title: string; body: string };

export type FilteredReview = { id: string; rating: number; title: string; body: string; verified: boolean; meta: string; format?: string; shown?: Shown };

const pickText = (root: Element, sel: string) => {
  const node = root.querySelector(sel);
  // Prefer the original (untranslated) span when Amazon nests one. Without it
  // (a local review), a title also holds its star rating's alt text, dropped.
  const original = node?.querySelector('.cr-original-review-content');

  if (original) return original.textContent!.trim();

  return (node?.textContent ?? '').replace(node?.querySelector('.a-icon-alt')?.textContent ?? '', '').trim();
};

// A review of the review pages, or of the product page's top reviews, whose
// title and text sit under their own hooks.
export const parseFilteredReview = (review: Element): FilteredReview => {
  const ratingEl = review.querySelector('[data-hook="review-star-rating"], [data-hook="cmps-review-star-rating"]');
  const format = review.querySelector('a[data-hook="format-strip"]');

  return {
    id: review.id,
    rating: parseInt(ratingEl?.textContent?.match(/(\d)(?:\.\d)?/)?.[1] ?? '0', 10),
    title: pickText(review, '[data-hook="review-title"], [data-hook="reviewTitle"]'),
    body: pickText(review, '[data-hook="review-body"], [data-hook="reviewRichContentContainer"]'),
    verified: !!review.querySelector('[data-hook="avp-badge"]'),
    meta: review.querySelector('[data-hook="review-date"]')?.textContent?.trim() ?? '',
    format: format ? cleanFormatStrip(format) : undefined,
  };
};

// A review as the review search and a summary point's cards show it: in the
// shopper's language when Amazon translated it.
export const cardFields = (r: FilteredReview): SearchReviewFields => ({
  rating: r.rating,
  title: r.shown?.title || r.title,
  body: r.shown?.body || r.body,
  meta: [r.verified ? '\u2713 Verified' : '', r.meta, r.format?.replaceAll(VAR_SEP, ', ')].filter(Boolean).join(' \u00b7 '),
});

// ---- Search grids ----

// Search (current and legacy), browse/promo pages and brand stores list the
// same product cards in their own grids, with the ASIN in `data-csa-c-item-id`
// or on an inner `[data-asin]`.
export const RESULT_ITEMS = '.s-result-item[data-asin]:not([data-asin=""]):not(.AdHolder), .dcl-html-grid > [data-csa-c-item-id^="amzn1.asin."], [data-testid="product-grid-container"] > ul > li';

// A card's rating count, which the grid rewrites into its score.
export const cardRatingEl = (item: Element) =>
  item.querySelector('[data-cy="reviews-block"] a span.a-size-mini') ||
  item.querySelector('[data-cy="reviews-block"] .a-row.a-size-small a span.a-size-small') ||
  item.querySelector('.sg-row .a-spacing-top-micro .a-link-normal span.a-size-base') ||
  item.querySelector('a[href*="#customerReviews"] span.a-size-mini');

export type GridCard = { item: Element; asin: string; ratingEl: Element | null; duplicate: boolean };

// The grid's cards, in page order, each once: a card an earlier one covers (the
// same listing, a variant in its swatches, or a same-family twin) is a duplicate.
// `ratingElOf` finds a card's rating count. Lazy, so a caller removing a
// duplicate does it before the next card is read.
export function* gridCards(items: Iterable<Element>, ratingElOf: (item: Element) => Element | null): Generator<GridCard> {
  const seenASINs = new Set<string>();
  const seenKeys = new Set<string>();

  for (const item of items) {
    // A sponsored carousel is one result slot whose cards are result items too.
    // Only the slots are results: a carousel card that claimed an ASIN or a
    // variant family first would get its organic twin removed.
    if (item.parentElement?.closest('.s-result-item') || item.querySelector('.s-shopping-adviser')) continue;

    const asin = item.getAttribute('data-asin') || item.querySelector('[data-asin]')?.getAttribute('data-asin') ||
      item.getAttribute('data-csa-c-item-id')?.match(/asin\.([A-Z0-9]{10})/)?.[1];

    if (!asin) continue;

    // Already covered by an earlier card: the same listing, or a variant in its swatches.
    if (seenASINs.has(asin)) { yield { item, asin, ratingEl: null, duplicate: true }; continue; }

    const swatchASINs = [...item.querySelectorAll('[data-csa-c-swatch-url]')]
      .flatMap(el => el.getAttribute('data-csa-c-swatch-url')?.match(/\/dp\/([A-Z0-9]{10})/)?.[1] || []);

    if (swatchASINs.some(a => seenASINs.has(a))) { yield { item, asin, ratingEl: null, duplicate: true }; continue; }

    swatchASINs.forEach(a => seenASINs.add(a));
    seenASINs.add(asin);

    const ratingEl = ratingElOf(item);

    if (!ratingEl) { yield { item, asin, ratingEl: null, duplicate: false }; continue; }

    // Fallback dedup: color/style variants Amazon lists as separate ASINs without
    // swatch metadata. Variants share one review pool, so same brand + identical
    // review count ⇒ same family. (aria-label count is never rewritten by us.)
    const reviewCount = parseInt(
      (ratingEl.closest('a')?.getAttribute('aria-label') || '').replace(/\D/g, ''), 10
    ) || 0;

    const titleKey = (item.querySelector('[data-cy="title-recipe"] h2')?.textContent || '')
      .toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').trim().split(/\s+/).slice(0, 3).join(' ');

    if (reviewCount >= 20 && titleKey) {
      const dupKey = `${titleKey}|${reviewCount}`;

      if (seenKeys.has(dupKey)) { yield { item, asin, ratingEl, duplicate: true }; continue; }

      seenKeys.add(dupKey);
    }

    yield { item, asin, ratingEl, duplicate: false };
  }
}

// The rating popover a card's stars open: the histogram and the rating count.
export const popoverUrl = (asin: string) => `/gp/customer-reviews/widgets/average-customer-review/popover/ref=dpx_acr_pop_?contextId=dpx&asin=${asin}`;

const htmlToElement = (html: string) => {
  const template = document.createElement('template');
  template.innerHTML = html.trim();

  // SAFETY: Amazon's histogram popover HTML opens with its wrapper element; if it
  // ever doesn't, querySelector throws into parsePopover's catch.
  return template.content.firstChild as Element;
};

export const parsePopover = (ratingText: string) => {
  try {
    const template = htmlToElement(ratingText);

    const totalReviews = parseInt(
      template.querySelector('[data-hook="total-review-count"]')?.textContent?.trim().replace(/\D/g, '') || '0', 10
    );

    const fiveStars = parseInt(
      template.querySelector('#histogramTable li:first-child .a-section.a-spacing-none.a-text-right')?.textContent?.trim().replace('%', '') || '0', 10
    );

    const oneStars = parseInt(
      template.querySelector('#histogramTable li:last-child .a-section.a-spacing-none.a-text-right span:last-child')?.textContent?.trim().replace('%', '') || '0', 10
    );

    return { fiveStars, oneStars, totalReviews };
  } catch (e) {
    console.error('Error parsing rating:', e);

    return { fiveStars: 0, oneStars: 0, totalReviews: 0 };
  }
};
