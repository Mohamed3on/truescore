import { addCommas, npsColor } from '../shared/utils';
import { buildReviewPanel } from '../shared/review-panel';
import { setupSpaInjector } from '../shared/spa-injector';
import { createIslandShell } from '../shared/score-island';
import { fetchRating, fetchReviews, getLocale, getScore, insightsOf, reviewFields, reviewToText, variationDims, variants } from '../shared/ikea';
import { renderVariationCard } from '../shared/variation-table';

const extractItemNo = () => {
  const match = location.pathname.match(/(\d{7,})\/?$/);

  return match ? match[1] : null;
};

const appendScore = (ratingBtn: Element, { score, nps }: { score: number; nps: number }) => {
  if (ratingBtn.querySelector('.nps-score-badge')) return;
  const badge = document.createElement('span');
  // The pdp marker keeps cleanup() off the PLP grid script's badges, which
  // share .nps-score-badge on this same page (listing carousels).
  badge.className = 'nps-score-badge nps-pdp-badge';
  badge.style.cssText = `color:${npsColor(nps)};font-weight:600;font-size:14px;margin-left:8px;white-space:nowrap;`;
  badge.textContent = `${addCommas(String(score))} (${Math.round(nps)}%)`;
  ratingBtn.appendChild(badge);
};

const buildInsightsPanel = (data: any) => {
  const { recommend, ratings } = insightsOf(data);

  let html = '';

  if (recommend) {
    html += `<div style="margin-bottom:12px;display:flex;align-items:center;gap:6px;font-size:13px">
      <strong>${recommend.pct}%</strong> recommend this
      <span style="color:#888;font-size:11px">(${recommend.count}/${recommend.total})</span>
    </div>`;
  }

  for (const attr of ratings) {
    const pct = (attr.ratingValue / attr.ratingRange) * 100;
    const hue = Math.min(120, Math.max(0, (pct - 50) * 3));
    html += `<div style="display:flex;align-items:center;gap:8px;margin-bottom:5px">
      <span style="width:170px;flex-shrink:0;font-size:12px;overflow-wrap:break-word">${attr.label}</span>
      <div style="flex:1;height:6px;background:#e0e0e0;border-radius:3px;overflow:hidden">
        <div style="width:${pct}%;height:100%;background:hsl(${hue},70%,40%);border-radius:3px"></div>
      </div>
      <span style="width:26px;text-align:right;font-size:12px;font-weight:600">${attr.ratingValue.toFixed(1)}</span>
    </div>`;
  }

  if (!html) return null;

  const host = document.createElement('div');
  host.className = 'nps-insights';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `<div style="margin:16px 0;padding:14px;border-radius:8px;background:#f5f5f5;line-height:1.5;color:#333;">${html}</div>`; // safe: browser extension with controlled data

  return host;
};

const cleanup = () => {
  document.querySelectorAll('.nps-insights').forEach((el) => el.remove());
  document.querySelectorAll('.nps-pdp-badge').forEach((el) => el.remove());
  document.querySelectorAll('.ars-wrapper').forEach((el) => el.remove());
};

setupSpaInjector({
  match: () => !!(getLocale() && extractItemNo()),
  load: async () => {
    const locale = getLocale();
    const itemNo = extractItemNo();

    if (!locale || !itemNo) return null;
    // Reviews start downloading alongside the rating, which only decides whether
    // the island shows — not once the page has an anchor for it.
    const reviews = fetchReviews(locale.country, locale.lang, itemNo);
    const data = await fetchRating(locale.country, locale.lang, itemNo);

    if (!data) return null;
    const reviewCount = data.totalReviewCount ?? 0;

    return { itemNo, scoreData: getScore(data), panel: buildInsightsPanel(data), reviewCount, reviews: reviewCount >= 5 ? reviews : null };
  },
  inject: ({ itemNo, scoreData, panel, reviewCount, reviews }) => {
    if (scoreData) {
      const ratingBtn = document.querySelector('button.pipf-rating');

      if (ratingBtn && !ratingBtn.querySelector('.nps-score-badge')) appendScore(ratingBtn, scoreData);
    }

    const ugc = document.querySelector('.js-ugc-container');

    if (panel && !document.body.contains(panel) && ugc) ugc.after(panel);
    const anchor = document.querySelector('.nps-insights') || ugc;

    if (reviews && anchor && !document.querySelector('.ars-wrapper')) {
      const island = createIslandShell();
      buildReviewPanel(island, {
        key: `ikea-summary-${itemNo}`,
        total: reviewCount,
        ...reviews,
        score: scoreData?.score,
        text: reviewToText,
        card: reviewFields,
        exampleQuery: 'quality OR assembly',
      });
      anchor.after(island);
      const values = variants(itemNo);

      if (values.size) void reviews.all.then((all) => {
        const dims = variationDims(all, values);

        if (dims.length) island.append(renderVariationCard(dims, { animate: true, summarize: { key: `ikea-summary-${itemNo}`, text: reviewToText, card: reviewFields } }));
      });
    }
  },
  cleanup,
  expect: ({ scoreData, reviews }) => ({ ...(scoreData && { 'pdp-badge': '.nps-pdp-badge' }), ...(reviews && { 'pdp-panel': '.ars-wrapper' }) }),
});
