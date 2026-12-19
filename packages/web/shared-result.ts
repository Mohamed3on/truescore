import { MIN_TALLY_PEOPLE, signedNet, speakersOf, type TitleTally } from '@truescore/gmaps-shared';
import type { McpItem, McpList } from '../extension/src/mcp/types';
import type { SharedLookupEvent } from './shared-lookup';

const number = (value: number) => value.toLocaleString();

const counted = (value: number, noun: string) => `${number(value)} ${noun}${value === 1 ? '' : 's'}`;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.textContent = text;

  return element;
}

function showHeading(root: HTMLElement, title: string, url: string, source: string) {
  const heading = node('h1', title);
  heading.id = 'sharedTitle';
  root.replaceChildren(heading);
  const parsed = URL.parse(url);

  if (parsed && ['https:', 'http:'].includes(parsed.protocol)) {
    const link = node('a', source);
    link.href = parsed.href;
    root.append(link);
  }

  document.title = `${title} · TrueScore`;
}

function showItem(root: HTMLElement, item: McpItem) {
  showHeading(root, item.name || `${item.site} item`, item.url, `View on ${item.site}`);
  const score = node('p', item.truescore == null ? 'TrueScore unavailable' : `TrueScore ${number(item.truescore)}`);
  score.className = 'shared-score';
  const reviewCount = counted(item.reviewCount, 'review');
  const meta = node('p', item.positivePct == null ? reviewCount : `${signedNet(item.positivePct)}% net positive · ${reviewCount}`);
  meta.className = 'shared-meta';
  root.append(score, meta);

  if (item.stars?.length) {
    const histogram = node('ul');
    histogram.className = 'shared-histogram';
    histogram.setAttribute('aria-label', 'Ratings by star');

    const levels = item.stars.length;
    item.stars.toReversed().forEach((count, i) => {
      const stars = counted(levels - i, 'star');
      histogram.append(node('li', `${stars} · ${number(count)}`));
    });
    root.append(histogram);
  }

  if (item.facts) {
    const facts = node('dl');

    for (const [label, value] of Object.entries(item.facts)) {
      if (value != null && value !== '') facts.append(node('dt', label), node('dd', String(value)));
    }

    if (facts.children.length) {
      const details = node('details');
      details.append(node('summary', 'Rating details'), facts);
      root.append(details);
    }
  }

  if (item.pending?.length) root.append(node('p', `Still being calculated · ${item.pending.join(', ')}`));

  if (item.reviewsNote) root.append(node('p', item.reviewsNote));

  if (!item.reviews.length) return;
  const reviews = node('details');
  const list = node('ul');

  for (const review of item.reviews) {
    const entry = node('li');
    entry.append(node('strong', `${review.rating} of 5 stars${review.title ? ` · ${review.title}` : ''}`));

    if (review.text) entry.append(node('p', review.text));
    list.append(entry);
  }

  reviews.append(node('summary', `Read ${counted(item.reviews.length, 'review')}`), list);
  root.append(reviews);
}

function showListing(root: HTMLElement, reading: McpList) {
  const reddit = reading.site === 'Reddit';
  showHeading(root, reddit ? 'Reddit threads' : `${reading.site} results`, reading.url, `View on ${reading.site}`);

  const note = reddit ? 'Posts in Reddit’s order.' : reading.note;

  if (note) root.append(node('p', note));

  if (!reading.items.length) {
    root.append(node('p', 'No results on this page.'));

    return;
  }

  const list = node('ol');

  for (const item of reading.items) {
    const entry = node('li');
    const link = node('a', item.name);
    link.href = `?${new URLSearchParams({ url: item.url })}`;
    const count = counted(item.reviewCount, reddit ? 'comment' : 'review');
    const summary = item.truescore == null ? count : `TrueScore ${number(item.truescore)} · ${count}`;
    const meta = node('p', summary);
    meta.className = 'shared-meta';
    entry.append(link, meta);
    list.append(entry);
  }

  root.append(list);
}

type Option = Omit<TitleTally, 'reads'>;

const net = (option: Option) => option.count.for - option.count.against;

export function drawSharedResult(root: HTMLElement): (event: SharedLookupEvent) => void {
  const options = new Map<string, Option>();
  const reasons = new Map<string, string>();
  const question = node('p');
  const list = node('ol');
  const note = node('p');
  let title = '';
  let comments = 0;

  const redraw = () => {
    const ranked = [...options.values()].filter((option) => speakersOf(option.count) >= MIN_TALLY_PEOPLE);
    ranked.sort((a, b) => net(b) - net(a) || a.count.against - b.count.against || b.count.upFor - a.count.upFor);
    list.replaceChildren(...ranked.map((option) => {
      const card = node('li');
      const { count } = option;
      const mixed = count.mixed ? ` · ${count.mixed} mixed` : '';
      const figures = node('p', `${count.for} for · ${count.against} against${mixed}`);
      figures.className = 'shared-meta';
      card.append(node('h3', option.name), figures);
      const reason = reasons.get(option.key);

      if (reason) card.append(node('p', reason));

      return card;
    }));
  };

  return (event) => {
    switch (event.type) {
      case 'item':
        showItem(root, event.item);
        break;
      case 'list':
        showListing(root, event.list);
        break;
      case 'thread':
        title = event.title;
        comments = event.comments;
        showHeading(root, title || 'Reddit thread', event.url, 'View thread on Reddit');
        root.append(node('h2', 'Reddit Tally'), question, node('p', `From ${number(comments)} eligible ${comments === 1 ? 'comment' : 'comments'} loaded from Reddit`), list, note);
        break;
      case 'tally-question':
        question.textContent = event.question === title ? '' : event.question;
        break;
      case 'tally-option':
        options.set(event.option.key, event.option);
        redraw();
        break;
      case 'tally-reason':
        reasons.set(event.key, event.text);
        redraw();
        break;
      case 'tally-done': {
        const once = [...options.values()].filter((option) => speakersOf(option.count) === 1).length;

        if (!comments) note.textContent = 'No eligible comments to tally.';
        else if (!list.children.length) note.textContent = 'No options were discussed by at least two people.';
        else if (once) note.textContent = `${number(once)} ${once === 1 ? 'option was' : 'options were'} named once.`;
        break;
      }
    }
  };
}
