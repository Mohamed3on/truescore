import { test, expect, describe, mock, jest, beforeEach, afterEach } from 'bun:test';
import type { Stance } from '@truescore/gmaps-shared';

// Jev's read, stubbed: what the next search's matches say, or null — Jev unread,
// the star share it always showed.
let nextStances: ((texts: string[]) => Stance[]) | null = null;
const jev = await import('./jev');

await mock.module('./jev', () => ({ ...jev, readStances: async (_q: string, texts: string[]) => nextStances?.(texts) ?? null }));

const { buildSearchSection, buildReviewCard, localSearchAsk, orSearch, queryTerms } = await import('./review-search');

type R = { rating: number; title: string; body: string };

const review = (rating: number, title: string, body = ''): R => ({ rating, title, body });

const mount = (opts: Partial<Parameters<typeof buildSearchSection<R>>[0]> & { reviews: R[] }) =>
  buildSearchSection<R>({
    fields: (r) => ({ rating: r.rating, title: r.title, body: r.body }),
    toText: (r) => `${r.title}. ${r.body}`,
    summaryPrompt: 'summarize',
    exampleQuery: 'battery',
    ...opts,
  });

// The `kind` of element under `selector`; anything else fails the test here.
const elementAt = <E extends Element>(root: ParentNode, selector: string, kind: new () => E): E => {
  const found = root.querySelector(selector);

  if (!(found instanceof kind)) throw new Error(`no ${kind.name} at ${selector}`);

  return found;
};

// The section renders asynchronously (findMatches is awaited even locally), and
// input is debounced — drive render() by dispatching and running the (fake) clock.
// The header's read waits for the query to stand (STANCE_SETTLE_MS), so a test
// of it waits longer.
const SETTLED = 1200;

// Step a fake clock, letting the awaits between timers resolve at each step.
const wait = async (ms: number) => {
  for (let t = 0; t < ms; t += 10) {
    jest.advanceTimersByTime(10);
    await new Promise((r) => setImmediate(r));
  }
};

const search = async (section: HTMLElement, query: string, ms = 400) => {
  const input = elementAt(section, '.ars-search-input', HTMLInputElement);
  input.value = query;
  input.dispatchEvent(new Event('input'));
  await wait(ms);
};

// A remote OR-Search over an in-memory term search: each term finds the reviews
// holding it and claims `counts[term]` hits (a site's endpoint counts past its page).
type D = { body: string; date: string };

const termSearch = (reviews: D[], counts: Record<string, number> = {}) => {
  const calls: string[] = [];

  const search = orSearch(async (term: string) => {
    calls.push(term);
    const hits = reviews.filter((r) => r.body.includes(term));

    return { reviews: hits, total: counts[term] ?? hits.length };
  }, { text: (r) => r.body, date: (r) => r.date });

  return { search, calls };
};

describe('orSearch', () => {
  test("unions the terms' hits, each review once, newest first", async () => {
    const { search } = termSearch([
      { body: 'dog friendly', date: '2026-01-01' },
      { body: 'cat and dog', date: '2026-03-01' },
      { body: 'cat only', date: '2026-02-01' },
    ]);

    const { matches } = await search(['dog', 'cat']);
    expect(matches.map((r) => r.body)).toEqual(['cat and dog', 'cat only', 'dog friendly']);
  });

  test("one term's count is the site's own; several terms' is the union's size", async () => {
    const reviews = [{ body: 'dog', date: '2026-01-01' }, { body: 'cat and dog', date: '2026-02-01' }];
    const { search } = termSearch(reviews, { dog: 140, cat: 90 });
    expect((await search(['dog'])).total).toBe(140);
    expect((await search(['dog', 'cat'])).total).toBe(2);
  });

  test('a repeated query is served from the cache', async () => {
    const { search, calls } = termSearch([{ body: 'dog', date: '2026-01-01' }]);
    await search(['dog', 'cat']);
    const again = await search(['dog', 'cat']);
    expect(calls).toEqual(['dog', 'cat']);
    expect(again.matches.map((r) => r.body)).toEqual(['dog']);
  });
});

describe('queryTerms', () => {
  test('splits on a case-insensitive OR and lowercases', () => {
    expect(queryTerms('Battery or Strap')).toEqual(['battery', 'strap']);
    expect(queryTerms('battery')).toEqual(['battery']);
  });
});

describe('buildSearchSection', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('a match count is quoted against the whole corpus, not just the hits', () => {
    const section = mount({ reviews: [review(5, 'great battery'), review(1, 'awful strap')] });
    const input = elementAt(section, '.ars-search-input', HTMLInputElement);
    expect(input.placeholder).toContain('2 reviews');
  });

  test('caps the rendered results and says so', async () => {
    const reviews = Array.from({ length: 120 }, (_, i) => review(5, `battery note ${i}`));
    const section = mount({ reviews });
    await search(section, 'battery');

    expect(section.querySelectorAll('.ars-search-review').length).toBe(50);
    const notice = section.querySelector('.ars-search-truncated');
    expect(notice?.textContent).toContain('Showing first 50');
  });

  test('counts every match while rendering only the first page of them', async () => {
    const reviews = Array.from({ length: 120 }, (_, i) => review(5, `battery note ${i}`));
    const section = mount({ reviews });
    await search(section, 'battery');
    expect(section.querySelector('.ars-search-count')?.textContent).toBe('120');
    expect(section.querySelector('.ars-search-summary')?.textContent).toContain('of 120 reviews');
  });

  test('an OR query unions its terms', async () => {
    const section = mount({ reviews: [review(5, 'great battery'), review(1, 'awful strap'), review(3, 'nothing relevant')] });
    await search(section, 'battery OR strap');
    expect(section.querySelectorAll('.ars-search-review').length).toBe(2);
  });

  test('a remote search reports its own total, not the page it handed back', async () => {
    const section = mount({
      reviews: [],
      total: 9000,
      search: async () => ({ matches: [review(5, 'battery good')], total: 412 }),
    });

    await search(section, 'battery');
    expect(section.querySelector('.ars-search-count')?.textContent).toBe('412');
    expect(section.querySelector('.ars-search-summary')?.textContent).toContain('of 9,000 reviews');
  });

  test('mountSummarize replaces the built-in button and gets the matched texts', async () => {
    let got: { query: string; texts: string[] } | null = null;

    const section = mount({
      reviews: [review(5, 'battery lasts'), review(1, 'strap frays')],
      mountSummarize: (host, query, texts) => { got = { query, texts }; host.textContent = 'widget'; },
    });

    expect(elementAt(section, '.ars-search-sum-btn', HTMLElement).style.display).toBe('none');

    await search(section, 'battery');
    expect(got!.query).toBe('battery');
    expect(got!.texts).toEqual(['battery lasts. ']);
  });

  test('a query-aware prompt is built per search', async () => {
    const seen: string[] = [];

    const section = mount({
      reviews: [review(5, 'battery lasts')],
      summaryPrompt: (q) => {
        seen.push(q);

        return `about ${q}`;
      },
      mountSummarize: () => {},
    });

    await search(section, 'battery');
    // The prompt fn is only called when a summary is actually requested; the
    // section holds the function rather than a baked string.
    expect(seen).toEqual([]);
    expect(section.querySelectorAll('.ars-search-review').length).toBe(1);
  });

  test('unrated reviews count as matches but stay out of the %-positive chip', async () => {
    const section = mount({ reviews: [review(5, 'battery a'), review(5, 'battery b'), review(1, 'battery c'), review(0, 'battery d')] });
    await search(section, 'battery', SETTLED);
    expect(section.querySelector('.ars-search-count')?.textContent).toBe('4');
    // (2 loved − 1 hated) / 3 rated, not / 4 matches.
    expect(section.querySelector('.ars-search-score')?.textContent).toBe('33%');
  });

  test('a match set with no ratings shows no chip', async () => {
    const section = mount({ reviews: [review(0, 'battery a')] });
    await search(section, 'battery', SETTLED);
    expect(section.querySelector('.ars-search-score')?.textContent).toBe('');
  });

  test('holds the score\'s place while the matches are read, then fills it once', async () => {
    const section = mount({ reviews: [review(5, 'battery a'), review(1, 'battery b')] });
    await search(section, 'battery');
    expect(section.querySelector('.ars-search-score')?.textContent).toBe('…');
    await wait(SETTLED - 400);
    expect(section.querySelector('.ars-search-score')?.textContent).toBe('0%');
  });

  test('read by Jev, the header shows what the matches say, and its counts filter the list', async () => {
    // A 5★ review that complains about the battery counts as a complaint.
    nextStances = (texts) => texts.map((t) => (t.includes('dies') ? 'complain' : t.includes('lasts') ? 'praise' : 'mixed'));
    const section = mount({ reviews: [review(5, 'battery lasts'), review(5, 'battery dies fast'), review(4, 'battery lasts long'), review(3, 'battery is a battery')] });
    await search(section, 'battery', SETTLED);
    nextStances = null;
    const score = section.querySelector<HTMLElement>('.ars-search-score')!;
    expect(score.querySelector('.ts-op-share')?.textContent).toBe('67%');
    expect(score.title).toBe('2 praise · 1 complain · 1 mixed or neutral');
    const [up, down] = [...section.querySelectorAll<HTMLButtonElement>('.ars-search-summary .ts-op-filter')];
    expect([up!.textContent, down!.textContent]).toEqual(['▲2', '▼1']);
    // Each listed review is marked with what it says.
    expect([...section.querySelectorAll('.ars-search-review .ts-stance')].map((m) => m.textContent)).toEqual(['▲', '▼', '▲', '●']);
    down!.click();
    expect(down!.getAttribute('aria-pressed')).toBe('true');
    expect([...section.querySelectorAll('.ars-search-title')].map((t) => t.textContent)).toEqual(['battery dies fast']);
    down!.click();
    expect(section.querySelectorAll('.ars-search-review').length).toBe(4);
  });

  test('clearing the box hides the results', async () => {
    const section = mount({ reviews: [review(5, 'battery lasts')] });
    await search(section, 'battery');
    expect(elementAt(section, '.ars-search-list', HTMLElement).style.display).toBe('');
    await search(section, '');
    expect(elementAt(section, '.ars-search-list', HTMLElement).style.display).toBe('none');
  });
});

describe('localSearchAsk', () => {
  const fields = (r: R) => ({ rating: r.rating, title: r.title, body: r.body });

  test("an Ask's Search matches every review in hand, scored over its rated matches", async () => {
    const reviews = [review(5, 'great battery'), review(1, 'battery died'), review(5, 'nice strap'), review(0, 'battery ok')];
    const ask = localSearchAsk(Promise.resolve(reviews), fields, (r) => r.title, document.body);
    // (1 loved − 1 hated) / 2 rated; the unrated match still counts as found.
    expect(await ask.search('Battery OR zip', () => {})).toEqual({
      texts: ['great battery', 'battery died', 'battery ok'],
      scorePct: 0,
      trustedReviews: 2,
    });
  });

  test("a Search's row opens its query in the island's search box", () => {
    const island = document.createElement('div');
    const section = mount({ reviews: [review(5, 'battery lasts')] });
    island.appendChild(section);
    localSearchAsk(Promise.resolve([]), fields, (r) => r.title, island).open!('strap OR battery');
    expect(elementAt(section, '.ars-search-input', HTMLInputElement).value).toBe('strap OR battery');
  });
});

describe('buildReviewCard', () => {
  test('highlights every occurrence of any term', () => {
    const card = buildReviewCard({ rating: 5, title: 'battery and strap', body: 'the battery again' }, ['battery', 'strap']);
    expect([...card.querySelectorAll('.ars-search-hl')].map((n) => n.textContent)).toEqual(['battery', 'strap', 'battery']);
  });

  test('overlapping terms do not double-wrap', () => {
    const card = buildReviewCard({ rating: 5, title: 'waterproofing', body: '' }, ['water', 'waterproof']);
    expect([...card.querySelectorAll('.ars-search-hl')].map((n) => n.textContent)).toEqual(['waterproof']);
  });
});
