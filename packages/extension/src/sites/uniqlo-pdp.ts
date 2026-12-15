import { addCommas, el, npsColor } from '../shared/utils';
import { setupSpaInjector } from '../shared/spa-injector';
import { renderVariationCard } from '../shared/variation-table';
import { fetchReviewData, fitLabel, getLocale, getScore, variationDims } from '../shared/uniqlo';
import { buildSummarizeWidget, PRODUCT_SUMMARY_PROMPT } from '../shared/review-summary';
import { quoteCards } from '../shared/review-search';
import { appendStat, buildRecentGauge, createIslandShell } from '../shared/score-island';
import { adjust, isSample, recentRatio } from '../shared/recency';

// Uniqlo reviews are overwhelmingly about fit, fabric, and sizing, so nudge those
// to the front as actionable buying tips rather than leaving them buried.
const UNIQLO_SUMMARY_PROMPT = `${PRODUCT_SUMMARY_PROMPT}

This is a clothing item. Treat fit and sizing as first-class: when reviewers agree on how it runs, give the concrete tip (e.g. "Runs small — size up if you're between sizes"). Reviews are prefixed with the size the reviewer bought when known — anchor sizing advice to those sizes (e.g. "M felt tight across the chest; L fit true"). Fold any care or styling tips reviewers mention (shrinkage, sheerness, layering, ironing) into the conclusion.`;

const extractProductId = () => {
  const match = location.pathname.match(/\/products\/([^/]+)/);

  return match ? match[1] : null;
};

// The buy-box rating (aggregate stars up by the title/price) shares the product
// title's layout column. <main> also holds the reviews section's own aggregate
// rating and the review cards' stars, so "first ITORating in <main>" is a hydration
// race that binds to whichever rendered first. Returns null until the buy-box rating
// has hydrated, letting the injector's mutation retry place it a beat later.
const findBuyBoxRating = (): Element | null =>
  document.querySelector('main h1')?.closest('.fr-ec-layout')?.querySelector('[data-testid="ITORating"]') ?? null;

const appendScore = (ratingEl: Element, { score, nps }: { score: number; nps: number }) => {
  const parent = ratingEl.parentElement;

  if (!parent || parent.querySelector('.nps-score-badge')) return;
  const badge = document.createElement('span');
  // The pdp marker keeps cleanup() off the PLP grid script's badges, which
  // share .nps-score-badge on this same page (recommendation carousels).
  badge.className = 'nps-score-badge nps-pdp-badge';
  badge.style.cssText = `color:${npsColor(nps)};font-weight:600;font-size:14px;margin-left:8px;white-space:nowrap;`;
  badge.textContent = `${addCommas(String(score))} (${Math.round(nps)}%)`;
  parent.appendChild(badge);
};

// === Variation breakdown (best-performing size / colour, tab through) ===

const buildVariations = (productId: string, reviews: any[]): HTMLElement | null => {
  const varDims = variationDims(reviews);

  if (!varDims.length) return null;

  return renderVariationCard(varDims, { summarize: { key: `uniqlo-summary-${productId}`, text: reviewText, card: reviewCard, summaryPrompt: UNIQLO_SUMMARY_PROMPT } });
};

const renderInsights = (productId: string, ratingEl: Element, rating: any, reviews: any[]) => {
  if (document.querySelector('.nps-insights')) return;
  const rc = rating?.rateCount;

  if (!rc) return;
  const { one = 0, two = 0, three = 0, four = 0, five = 0 } = rc;
  const total = one + two + three + four + five;

  if (total === 0) return;

  const bars = [
    { label: '5 stars', value: five },
    { label: '4 stars', value: four },
    { label: '3 stars', value: three },
    { label: '2 stars', value: two },
    { label: '1 star', value: one },
  ];

  const colors = ['#2e7d32', '#558b2f', '#f9a825', '#ef6c00', '#c62828'];

  let html = '';

  for (let i = 0; i < bars.length; i++) {
    const pct = Math.round((bars[i].value / total) * 100);
    html += `<div style="display:flex;align-items:center;gap:8px;margin-bottom:3px">
      <span style="width:55px;flex-shrink:0;font-size:12px">${bars[i].label}</span>
      <div style="flex:1;height:6px;background:#e0e0e0;border-radius:3px;overflow:hidden">
        <div style="width:${pct}%;height:100%;background:${colors[i]};border-radius:3px;min-width:${pct > 0 ? 2 : 0}px"></div>
      </div>
      <span style="width:32px;text-align:right;font-size:12px;color:#888">${pct}%</span>
    </div>`;
  }

  if (rating.fit != null) {
    const fitHue = Math.min(120, Math.max(0, (1 - Math.abs(rating.fit - 3) / 2) * 120));
    html += `<div style="margin-top:8px;font-size:13px">
      Fit: <strong style="color:hsl(${fitHue},70%,35%)">${fitLabel(rating.fit)}</strong>
      <span style="color:#888;font-size:11px">(${rating.fit.toFixed(1)}/5)</span>
    </div>`;
  }

  const panel = document.createElement('div');
  panel.className = 'nps-insights';
  panel.style.cssText = 'margin:12px 0;padding:14px;border-radius:8px;background:#f5f5f5;line-height:1.5;color:#333;';
  panel.innerHTML = html; // safe: browser extension with controlled data

  const variations = buildVariations(productId, reviews);

  if (variations) {
    variations.style.marginTop = '0';
    panel.prepend(variations);
  }

  placeInsights(ratingEl, panel);
};

// Idempotent placements, re-run on every inject: they move a panel back under the
// buy-box rating if the host re-rendered around it, and no-op (no mutation, so no
// re-inject loop) when it's already there.
const placeInsights = (ratingEl: Element, panel: Element) => {
  const gutter = ratingEl.closest('.gutter-container');

  if (gutter && gutter.nextElementSibling !== panel) gutter.after(panel);
};

// Sit in the buy-box, directly under the rating row (above the fold) instead of
// after the far-down insights panel. Anchor to the rating's top-level block in the
// product-info column so the widget spans that column's width.
const placeIsland = (ratingEl: Element, wrapper: Element) => {
  const gutter = ratingEl.closest('.gutter-container');
  const block = gutter ? [...gutter.children].find((c) => c.contains(ratingEl)) : null;
  const anchor = block ?? ratingEl;

  if (anchor.nextElementSibling !== wrapper) anchor.after(wrapper);
};

// === LLM review summary (praised / complaints / better alternative / verdict) ===

const bareText = (r: any) => [r.title, r.comment].filter(Boolean).join(': ').trim();

// A review as the model reads it: after the size bought, when known.
const reviewCard = (r: any) => ({ rating: r.rate, title: r.title, body: r.comment, meta: r.purchasedSize && `Bought size ${r.purchasedSize}` });
const reviewText = (r: any) => (r.purchasedSize ? `[Bought size ${r.purchasedSize}] ${bareText(r)}` : bareText(r));

const reviewTexts = (reviews: any[]): string[] => {
  const seen = new Set<string>();
  const texts: string[] = [];

  for (const r of reviews) {
    // Dedupe on the bare text — syndicated copies of a review repeat it verbatim.
    const text = bareText(r);

    if (!text || seen.has(text)) continue;
    seen.add(text);
    texts.push(reviewText(r));
  }

  return texts;
};

const addSummarizeUI = (
  ratingEl: Element,
  productId: string,
  texts: string[],
  reviews: any[],
  scoreData: { score: number; nps: number; total: number } | null
) => {
  if (document.querySelector('.ars-wrapper')) return;

  const wrapper = createIslandShell();

  // The reviews arrive newest-first (sort=submission_time), so they carry the
  // Amazon-style recent-positive gauge and the adjusted score it damps — where
  // they are a sample of more; all of an item's reviews are just its share.
  const ratio = recentRatio(reviews.map((r) => r.rate));

  if (ratio != null) {
    const gauge = buildRecentGauge(ratio);
    wrapper.appendChild(gauge);

    if (scoreData && !isSample(reviews.length, scoreData.total)) {
      gauge.querySelector('.ars-gauge-when')?.remove();
    } else {
      const stats = el('div', 'ars-stats');

      if (scoreData) appendStat(stats, addCommas(adjust(scoreData.score, ratio)), 'adjusted');
      appendStat(stats, String(reviews.length), 'analyzed');
      wrapper.appendChild(stats);
    }
  }

  buildSummarizeWidget({
    wrapper,
    cacheKey: `uniqlo-summary-${productId}`,
    summaryPrompt: UNIQLO_SUMMARY_PROMPT,
    fetchReviews: async () => texts,
    renderQuote: quoteCards(() => reviews, reviewText, reviewCard),
  });

  placeIsland(ratingEl, wrapper);
};

setupSpaInjector({
  match: () => !!extractProductId(),
  load: async () => {
    const locale = getLocale();
    const productId = extractProductId();

    if (!locale || !productId) return null;
    const data = await fetchReviewData(locale.country, locale.lang, productId);

    if (!data) return null;

    return { productId, rating: data.rating, reviews: data.reviews, scoreData: getScore(data.rating) };
  },
  inject: ({ productId, rating, reviews, scoreData }) => {
    const ratingEl = findBuyBoxRating();

    if (!ratingEl) return;

    if (scoreData && !ratingEl.parentElement?.querySelector('.nps-score-badge')) {
      appendScore(ratingEl, scoreData);
    }

    const insights = document.querySelector('.nps-insights');

    if (insights) placeInsights(ratingEl, insights);
    else renderInsights(productId, ratingEl, rating, reviews);

    const island = document.querySelector('.ars-wrapper');
    const texts = reviewTexts(reviews);

    if (island) placeIsland(ratingEl, island);
    else if (texts.length >= 5) addSummarizeUI(ratingEl, productId, texts, reviews, scoreData);
  },
  cleanup: () => {
    document.querySelectorAll('.nps-insights').forEach(el => el.remove());
    document.querySelectorAll('.nps-pdp-badge').forEach(el => el.remove());
    document.querySelectorAll('.ars-wrapper').forEach(el => el.remove());
  },
  expect: ({ scoreData }) => ({ ...(scoreData && { 'pdp-badge': '.nps-pdp-badge' }) }),
});
