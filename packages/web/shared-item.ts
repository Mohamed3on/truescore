import { DefaultChatTransport } from 'ai';
import { fetchJson, runAsk, signedNet, type AskMessage, type SearchMatches } from '@truescore/gmaps-shared';
import type { McpItem } from '../extension/src/mcp/types';
import type { SharedLookupEvent, SiteReviews, SiteReviewsRequest } from './shared-lookup';
import { counted, numberLabel, resultButton, resultNode as node } from './shared-dom';
import { renderMarkdown } from './markdown';

const readReviews = (request: SiteReviewsRequest, signal: AbortSignal) => fetchJson<SiteReviews & { error?: string }>('/api/site-reviews', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(request),
  signal,
});

const reviewText = ({ title, text }: McpItem['reviews'][number]) => [title, text].filter(Boolean).join(' — ').slice(0, 2500);

function mountItemAsk(root: HTMLElement, item: McpItem, url: string, signal: AbortSignal) {
  const reviewTexts = item.reviews.map(reviewText).filter(Boolean);

  if (!reviewTexts.length) return;
  const section = node('section', '', 'shared-section');
  const label = node('label', 'Ask about the reviews');
  label.htmlFor = 'item-ask-input';
  const form = node('form', '', 'shared-form');
  const input = node('input');
  input.id = label.htmlFor;
  input.placeholder = 'What would you like to know?';
  input.required = true;
  input.maxLength = 1000;
  const button = resultButton('Ask', 'submit');
  const answer = node('div', '', 'tally-answer');
  const status = node('p', '', 'shared-meta');
  status.setAttribute('role', 'status');
  form.append(input, button);
  section.append(label, form, status, answer);
  root.append(section);

  const search = async (query: string): Promise<SearchMatches> => {
    const data = await readReviews({ url, query }, signal);
    const texts = data.reviews.map(reviewText).filter(Boolean);
    let next = data.nextOffset;

    while (next != null && texts.length < 100) {
      const page = await readReviews({ url, query, offset: next }, signal);
      texts.push(...page.reviews.map(reviewText).filter(Boolean));
      next = page.nextOffset;
    }

    return { texts: texts.slice(0, 100), scorePct: data.score?.positivePct ?? 0, trustedReviews: data.score?.matches ?? data.total };
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const question = input.value.trim();

    if (!question || button.disabled) return;
    button.disabled = true;
    answer.replaceChildren();
    status.textContent = 'Reading the reviews…';

    try {
      const transport = new DefaultChatTransport<AskMessage>({ api: '/api/ask', body: { name: item.name ?? item.site, reviewTexts, scope: 'site' } });

      const result = await runAsk(transport, question, search, (view) => {
        if (view.text) renderMarkdown(answer, view.text);
        else if (view.searches.length) status.textContent = `Searching for “${view.searches.at(-1)?.query}”…`;
      }, signal);

      status.textContent = result.text ? '' : 'No answer came back. Try a more specific question.';
    } catch (error) {
      if (!signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      button.disabled = false;
    }
  });
}

export function mountSiteItem(root: HTMLElement, result: Extract<SharedLookupEvent, { type: 'item' }>, url: string, signal: AbortSignal) {
  const { item } = result;
  const overview = node('div', '', 'item-overview');
  const score = node('div', '', 'item-score');
  const caption = item.positivePct == null ? counted(item.reviewCount, 'rating') : `${signedNet(item.positivePct)}% net positive · ${counted(item.reviewCount, 'rating')}`;

  if (item.truescore == null) score.append(node('p', 'TrueScore unavailable', 'shared-meta'));
  else score.append(node('span', 'TrueScore'), node('strong', numberLabel(item.truescore)));

  score.append(node('p', caption, 'shared-meta'));
  overview.append(score);
  root.append(overview);

  const facts = Object.entries(item.facts ?? {}).filter(([, value]) => value != null && value !== '');

  if (facts.length || item.pending?.length) {
    const disclosure = node('details', '', 'shared-disclosure item-facts');
    disclosure.append(node('summary', 'Rating details'));
    const fields = node('dl');

    for (const [label, value] of facts) fields.append(node('dt', label), node('dd', String(value)));
    disclosure.append(fields);

    if (item.pending?.length) {
      const retry = node('a', 'Check again');
      retry.href = location.href;
      disclosure.append(node('p', `Still being calculated · ${item.pending.join(', ')}`, 'shared-meta'), retry);
    }

    root.append(disclosure);
  }

  if (item.reviewsNote) root.append(node('p', item.reviewsNote, 'shared-meta item-review-note'));

  const section = node('section', '', 'shared-section item-reviews');
  section.append(node('h2', 'Reviews'));
  const search = node('form', '', 'shared-form');
  const input = node('input');
  input.setAttribute('aria-label', 'Search reviews');
  input.placeholder = 'Search reviews';
  input.type = 'search';
  input.maxLength = 500;
  const searchButton = resultButton('Search', 'submit');
  const reset = resultButton('Clear filter');
  reset.hidden = true;
  const status = node('p', '', 'shared-meta');
  status.setAttribute('role', 'status');
  const list = node('ul', '', 'item-review-list');
  const more = resultButton('Load more reviews');
  let active: Omit<SiteReviewsRequest, 'offset' | 'url'> = {};
  let next = result.nextOffset;
  let shown = 0;
  let busy = false;
  const starRows: HTMLButtonElement[] = [];

  const append = (reviews: McpItem['reviews']) => {
    for (const review of reviews) {
      const row = node('li');
      const info = node('p', [`${review.rating} of 5`, review.date].filter(Boolean).join(' · '), 'shared-meta');
      row.append(info);

      if (review.title) row.append(node('h3', review.title));

      if (review.meta && review.meta !== item.name) row.append(node('p', review.meta, 'shared-meta'));

      if (review.text) row.append(node('p', review.text));
      list.append(row);
    }

    shown += reviews.length;
  };

  const report = (page: SiteReviews) => {
    next = page.nextOffset;
    more.hidden = next == null;
    const matches = page.score?.matches ?? page.total;
    const found = active.query ? `${counted(matches, 'match')}${page.score?.positivePct != null ? ` · ${signedNet(page.score.positivePct)}% net positive` : ''}` : '';

    if (!shown) status.textContent = active.rating ? 'No written reviews with this rating in the available sample.' : 'No reviews matched. Try a different search.';
    else status.textContent = [`Showing ${numberLabel(shown)} of ${counted(page.total, 'available review')}`, found].filter(Boolean).join(' · ');
  };

  const load = async (filter: typeof active, offset = 0) => {
    if (busy) return;
    busy = true;
    searchButton.disabled = true;
    more.disabled = true;
    status.textContent = 'Reading reviews…';

    try {
      const page = await readReviews({ url, offset, ...filter }, signal);

      if (!offset) {
        shown = 0;
        list.replaceChildren();
      }

      active = filter;
      append(page.reviews);
      reset.hidden = !filter.query && filter.rating == null;
      starRows.forEach((row) => row.setAttribute('aria-pressed', String(row.value === String(filter.rating))));
      report(page);
    } catch (error) {
      if (!signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      searchButton.disabled = false;
      more.disabled = false;
    }
  };

  if (item.stars?.length) {
    const chart = node('ul', '', 'item-histogram');
    chart.setAttribute('aria-label', item.reviews.length ? 'Filter reviews by rating' : 'Rating breakdown');
    const most = Math.max(1, ...item.stars);
    const levels = item.stars.length;

    item.stars.toReversed().forEach((count, index) => {
      const rating = levels - index;
      const row = node('li');
      const track = node('span', '', 'item-rating-track');
      const fill = node('span', '', 'item-rating-fill');
      fill.style.inlineSize = `${100 * count / most}%`;
      track.append(fill);
      const cells = [node('span', counted(rating, 'star')), track, node('span', numberLabel(count))];

      if (!item.reviews.length) {
        row.className = 'item-histogram-static';
        row.append(...cells);
        chart.append(row);

        return;
      }

      const filter = resultButton('');
      filter.value = String(rating);
      filter.disabled = !count;
      filter.setAttribute('aria-label', `Filter by ${counted(rating, 'star')}, ${counted(count, 'rating')}`);
      filter.setAttribute('aria-pressed', 'false');
      filter.append(...cells);
      filter.addEventListener('click', () => {
        if (busy) return;
        input.value = '';
        void load(active.rating === rating ? {} : { rating });
      });
      starRows.push(filter);
      row.append(filter);
      chart.append(row);
    });
    overview.append(chart);
  }

  if (!item.reviews.length) return;
  search.addEventListener('submit', (event) => { event.preventDefault(); void load({ query: input.value.trim() || undefined }); });
  reset.addEventListener('click', () => { input.value = ''; void load({}); });
  more.addEventListener('click', () => { if (next != null) void load(active, next); });
  search.append(input, searchButton);
  append(item.reviews);
  report({ reviews: item.reviews, total: result.reviewsTotal, nextOffset: result.nextOffset });
  section.append(search, status, reset, list, more);
  root.append(section);
  mountItemAsk(root, item, url, signal);
}
