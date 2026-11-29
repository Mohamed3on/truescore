import { test, expect, mock } from 'bun:test';
import { cacheSet, storeSet } from './cache';
import type { JSONSchema7 } from 'ai';
import * as realLlm from './llm';
import * as realJev from './jev';

const PARSED = { praised: ['Lasts long'], complaints: [], conclusion: 'Good.', betterAlternative: '' };

// Keep the rest of the module intact: module mocks are process-wide, and a bare
// factory blanked salvageObject for llm.test.ts whenever it ran after this file.
// A streamed summary, for the test that sets one: its partials, then the whole.
// `settle`: ms to wait after each, for a panel that draws them frame by frame.
let stream: { partials: any[]; whole: any; settle?: number; after?: (i: number) => void } | undefined;

mock.module('./llm', () => ({
  ...realLlm,
  summarize: async (_reviews: string[], _prompt: string, _schema: JSONSchema7 | null, onPartial?: (partial: any) => void) => {
    if (!stream) return PARSED;

    for (const [i, partial] of stream.partials.entries()) {
      onPartial?.(partial);

      if (stream.settle) await new Promise((r) => setTimeout(r, stream!.settle));
      stream.after?.(i);
    }

    return stream.whole;
  },
  askTransport: async () => { throw new Error('unused'); },
}));

// Jev's reads, for the test that sets them; the real ones otherwise.
type JevReads = { support?: typeof realJev.readSupport; answers?: typeof realJev.readAnswers };

const jev: JevReads = {};
const { readSupport, readAnswers } = realJev;

mock.module('./jev', () => ({
  ...realJev,
  readSupport: (...a: Parameters<typeof readSupport>) => (jev.support ?? readSupport)(...a),
  readAnswers: (...a: Parameters<typeof readAnswers>) => (jev.answers ?? readAnswers)(...a),
}));

// The `kind` of element under `selector`; anything else fails the test here.
const elementAt = <E extends Element>(root: ParentNode, selector: string, kind: new () => E): E => {
  const found = root.querySelector(selector);

  if (!(found instanceof kind)) throw new Error(`no ${kind.name} at ${selector}`);

  return found;
};

test('Re-summarize gets its label back once the new summary is on screen', async () => {
  const { buildSummarizeWidget } = await import('./review-summary');
  const cacheKey = 'review-summary-test-kw-durex';
  await storeSet(cacheKey, { parsed: PARSED, ts: 1 });
  const wrapper = document.createElement('div');
  buildSummarizeWidget({ wrapper, cacheKey, summaryPrompt: 'p', fetchReviews: async () => ['a review long enough to count'], renderQuote: () => null });
  await new Promise((r) => setTimeout(r, 0));

  const reBtn = elementAt(wrapper, '.ars-resummarize-btn', HTMLButtonElement);
  expect(reBtn.textContent).toBe('↻ Re-summarize');
  reBtn.click();
  expect(reBtn.disabled).toBe(true);
  expect(reBtn.textContent).toBe('⏳ Fetching reviews…');
  await new Promise((r) => setTimeout(r, 20));

  expect(reBtn.disabled).toBe(false);
  expect(reBtn.textContent).toBe('↻ Re-summarize');
  expect(wrapper.querySelector('.ars-summary-panel')?.textContent).toContain('Lasts long');
});

test('a promised auto-summarize waits for its answer, and a no spends no call', async () => {
  const { buildSummarizeWidget } = await import('./review-summary');
  // A key for getActiveLLM, so only the promise decides.
  Object.assign(chrome.storage, { sync: { get: async (name: string) => ({ [name]: 'key' }) } });

  try {
    const land = async (go: boolean) => {
      const wrapper = document.createElement('div');
      let decide!: (go: boolean) => void;
      buildSummarizeWidget({
        wrapper,
        cacheKey: `auto-summary-test-${go}`,
        summaryPrompt: 'p',
        fetchReviews: async () => ['a review long enough to count'],
        autoSummarize: new Promise<boolean>((resolve) => { decide = resolve; }),
        renderQuote: () => null,
      });
      const panel = () => wrapper.querySelector('.ars-summary-panel')?.textContent ?? '';
      await new Promise((r) => setTimeout(r, 20));
      expect(panel()).not.toContain('Lasts long');
      decide(go);
      await new Promise((r) => setTimeout(r, 20));

      return panel();
    };

    expect(await land(false)).not.toContain('Lasts long');
    expect(await land(true)).toContain('Lasts long');
  } finally {
    Reflect.deleteProperty(chrome.storage, 'sync');
  }
});

test("a receipt's reviews show as the site's cards, found by the text the model read, and as text when none holds it", async () => {
  const { buildSummarizeWidget } = await import('./review-summary');
  const { quoteCards } = await import('./review-search');
  const cacheKey = 'review-summary-test-receipt-cards';
  const reviews = [{ belt: 'BLUE', rating: 5, title: 'Great', body: 'Very detailed' }];
  const toText = (r: (typeof reviews)[number]) => `[Ranking: ${r.belt}] ${r.title}: ${r.body}`;
  const quotes = [toText(reviews[0]!), 'an unmatched review text'];
  await storeSet(cacheKey, { parsed: { ...PARSED, receipts: { 'Lasts long': { n: 2, quotes } } }, ts: 1 });
  let fetched = 0;
  const wrapper = document.createElement('div');
  buildSummarizeWidget({
    wrapper,
    cacheKey,
    summaryPrompt: 'p',
    fetchReviews: async () => quotes,
    renderQuote: quoteCards(() => (fetched++, reviews), toText, ({ rating, title, body }) => ({ rating, title, body })),
  });
  await new Promise((r) => setTimeout(r, 0));

  // A summary from the cache fetches its reviews only once a receipt opens.
  expect(fetched).toBe(0);
  elementAt(wrapper, '.ars-receipt', HTMLButtonElement).click();
  await new Promise((r) => setTimeout(r, 0));
  const box = wrapper.querySelector('.ars-receipt-quotes')!;
  expect([...box.children].map((c) => c.className)).toEqual(['ars-search-review', 'ars-receipt-quote']);
  expect(box.textContent).not.toContain('[Ranking');
  expect(fetched).toBe(1);
});

test("a complaint scores its own reviews' stars, when the texts carry them", async () => {
  const { withReceipts, renderStructuredSummary } = await import('./review-summary');
  const parsed = { ...PARSED, praised: [], complaints: ['Plane noise'] };
  const rated = ['5★ planes at 6am, but slept fine', '5★ loud planes, earplugs helped', '1★ planes all night', '4★ some plane noise'];
  jev.support = async (points) => points.map(() => [0, 1, 2, 3]);

  try {
    const checked = await withReceipts(parsed, rated);
    expect(checked.receipts['Plane noise']).toMatchObject({ n: 4, five: 2, one: 1 });
    const panel = document.createElement('div');
    renderStructuredSummary(panel, checked, () => null);
    await new Promise((r) => setTimeout(r, 50));
    expect(panel.querySelector('.ars-complaint-score')?.textContent).toBe('TrueScore 0 (25%)');

    // A summary saved before receipts kept stars: read from its quotes.
    const saved = { ...parsed, receipts: { 'Plane noise': { n: 3, quotes: ['5★ a', '5★ b', '5★ c'] } } };
    const old = document.createElement('div');
    renderStructuredSummary(old, saved, () => null);
    await new Promise((r) => setTimeout(r, 50));
    expect(old.querySelector('.ars-complaint-score')?.textContent).toBe('TrueScore 3 (100%)');

    // Texts without stars: the count alone.
    expect((await withReceipts(parsed, rated.map((t) => t.slice(3)))).receipts['Plane noise'].five).toBeUndefined();
  } finally {
    jev.support = undefined;
  }
});

test('the better alternative is the rival every review naming it prefers, not the sample', async () => {
  const { withReceipts } = await import('./review-summary');
  const naming = ['More tastes far better', 'Not half as good as More', 'A cheaper alternative to More', 'Went back to More'];
  const search = async () => ({ texts: naming, scorePct: 0, trustedReviews: 0 });
  const parsed = { ...PARSED, rivals: [{ name: 'More Zerup', aliases: ['More'], why: 'tastes less artificial' }] };
  const sample = ['a sample review that never names it'];
  jev.support = async (points) => points.map(() => [0, 0]);

  try {
    jev.answers = async (_q, texts) => texts.map((t) => (t.includes('cheaper') ? 'no' : 'yes'));
    const found = await withReceipts(parsed, sample, search);
    expect(found.betterAlternative).toBe('**More Zerup** — tastes less artificial');
    expect(found.receipts[found.betterAlternative]).toEqual({ n: 3, quotes: [naming[0], naming[1], naming[3]] });

    // Without a search, the reviews in hand that name it.
    jev.answers = async (_q, texts) => texts.map(() => 'yes');
    expect((await withReceipts(parsed, [...naming, 'unrelated'])).receipts['**More Zerup** — tastes less artificial'].n).toBe(4);

    // Jev can't read them: the model's own pick stands.
    jev.answers = async () => null;
    expect((await withReceipts({ ...parsed, betterAlternative: 'Model pick' }, sample, search)).betterAlternative).toBe('Model pick');
  } finally {
    jev.support = jev.answers = undefined;
  }
});

test('a summary shows as it is written, dim until checked, then drops and orders its points', async () => {
  const { buildSummarizeWidget } = await import('./review-summary');
  const wrapper = document.createElement('div');
  const panel = () => wrapper.querySelector('.ars-summary-panel')!;
  const bullets = (type: string) => [...panel().querySelectorAll<HTMLElement>(`.ars-section--${type} .ars-section-item`)];
  const seen: string[][] = [];
  let lasts: HTMLElement | undefined;
  stream = {
    partials: [
      { praised: ['Lasts'] },
      { praised: ['Lasts long', 'Qui'] },
      { praised: ['Lasts long', 'Quiet', 'Cheap'], complaints: ['Leaks'], conclusion: 'Go' },
    ],
    whole: { praised: ['Lasts long', 'Quiet', 'Cheap'], complaints: ['Leaks'], conclusion: 'Good.', betterAlternative: '', rivals: [] },
    after: (i) => {
      seen.push(bullets('praised').map((b) => `${b.textContent}${b.style.opacity === '0.5' ? ' (dim)' : ''}`));

      if (i === 0) {
        lasts = bullets('praised')[0];
        // The verdict leads the panel but is written last: its place is held.
        expect(panel().querySelector('.ars-conclusion-wait')).not.toBeNull();
        expect(panel().getAttribute('aria-busy')).toBe('true');
      }
    },
  };
  // One review makes "Quiet", too few to show; "Cheap" is the best backed.
  jev.support = async (points) => points.map((p) => (p === 'Quiet' ? [0] : p === 'Cheap' ? [0, 1, 2] : [0, 1]));

  try {
    buildSummarizeWidget({ wrapper, cacheKey: 'stream-test', summaryPrompt: 'p', fetchReviews: async () => ['r1', 'r2', 'r3'], renderQuote: () => null });
    elementAt(wrapper, '.ars-summarize-btn', HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 30));

    expect(seen).toEqual([['Lasts (dim)'], ['Lasts long (dim)', 'Qui (dim)'], ['Lasts long (dim)', 'Quiet (dim)', 'Cheap (dim)']]);
    expect(bullets('praised').map((b) => b.textContent)).toEqual(['Cheap3 reviews', 'Lasts long2 reviews']);
    // The bullet that streamed in is the one that moved, not a redraw.
    expect(bullets('praised')[1]).toBe(lasts);
    expect([...panel().querySelectorAll<HTMLElement>('.ars-section-item')].every((b) => !b.style.opacity)).toBe(true);
    expect(bullets('complaints').map((b) => b.textContent)).toEqual(['Leaks2 reviews']);
    expect(panel().firstElementChild!.textContent).toBe('Good.');
    expect(panel().getAttribute('aria-busy')).toBe('false');
  } finally {
    stream = undefined;
    jev.support = undefined;
  }
});

const mediaSummary = async (summaryCacheKey: string | null) => (await import('./review-summary')).buildMediaSummary({
  anchor: document.createElement('div').appendChild(document.createElement('div')), classPrefix: 'gr-summary', heading: 'Reader Reviews',
  summaryPrompt: 'p', summaryCacheKey, summaryTtl: 60_000, initialButtonLabel: '✦ Summarize', fetchReviews: async () => ['a review'],
});

// The verdict, then each point as "its mark's label: its text".
const mediaDraft = (section: HTMLElement) => {
  const body = section.querySelector('.gr-summary-body')!;
  const verdict = body.querySelector('.gr-summary-verdict');

  if (!verdict) return body.textContent;
  const points = [...body.querySelectorAll('.gr-summary-point')].map((li) => `${li.querySelector('.gr-summary-mark')!.getAttribute('aria-label')}: ${li.textContent}`);

  return [verdict.textContent, ...points].join(' | ');
};

test('a media summary keeps its progress note until the first words, then adds each point to its kind once its sentiment is written', async () => {
  const seen: string[] = [];
  let first: Element | undefined;
  const prose = { text: '**Prose** sings', sentiment: 'loved' };
  const ending = { text: '**The ending** drags', sentiment: 'disliked' };
  stream = {
    partials: [
      { verdict: '' },
      { verdict: 'Read' },
      { verdict: 'Read it', points: [{ text: '**Prose**' }] },
      { verdict: 'Read it', points: [{ text: '**Prose** sings', sentiment: 'lov' }] },
      { verdict: 'Read it', points: [prose, { text: '**The ending**' }] },
      { verdict: 'Read it', points: [prose, ending, { text: '**Her letters**' }] },
    ],
    whole: { verdict: 'Read it', points: [prose, ending, { text: '**Her letters** move', sentiment: 'loved' }] },
    // Past DRAFT_MS, so each partial has flowed in whole.
    settle: 200,
    after: (i) => {
      seen.push(mediaDraft(section));

      if (i === 4) first = section.querySelector('.gr-summary-point')!;
    },
  };
  const section = await mediaSummary(null);

  try {
    elementAt(section, '.gr-summary-btn', HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 6 * 200 + 50));
    expect(seen).toEqual(['✦ Summarizing…', 'Read', 'Read it', 'Read it', 'Read it | Loved: Prose sings', 'Read it | Loved: Prose sings | Didn’t enjoy: The ending drags']);
    // The last loved point joins its kind, above the complaint written before it.
    expect(mediaDraft(section)).toBe('Read it | Loved: Prose sings | Loved: Her letters move | Didn’t enjoy: The ending drags');
    expect(section.querySelector('.gr-summary-point')).toBe(first!);
  } finally {
    stream = undefined;
  }
});

// A media summary as the cache holds it: today's, or one from before verdicts and points.
type CachedMediaSummary =
  | { verdict: string; points: { text: string; sentiment: string }[] }
  | { recommendation: string; loved: string; dislikes: string };

test('a cached media summary shows on mount, and one cached in an older shape waits to be written again', async () => {
  const cache = (key: string, data: CachedMediaSummary) => cacheSet(key, data);
  await cache('media-summary-test-now', { verdict: 'Read it', points: [{ text: '**Prose** sings', sentiment: 'loved' }] });
  await cache('media-summary-test-old', { recommendation: 'Read it', loved: 'Prose', dislikes: '' });

  // The cached summary is read after the panel mounts.
  const mounted = async (key: string) => {
    const section = await mediaSummary(key);
    await new Promise((r) => setTimeout(r, 0));

    return section;
  };

  expect(mediaDraft(await mounted('media-summary-test-now'))).toBe('Read it | Loved: Prose sings');
  expect(mediaDraft(await mounted('media-summary-test-old'))).toBe('');
});

test('a free-form answer grows in place as it streams', async () => {
  const { renderFreeFormAnswer } = await import('./review-summary');
  const panel = document.createElement('div');
  panel.textContent = 'Summarizing…';
  renderFreeFormAnswer(panel, 'Mostly');
  const answer = panel.firstElementChild;
  renderFreeFormAnswer(panel, 'Mostly **good**');
  expect(panel.children.length).toBe(1);
  expect(panel.firstElementChild).toBe(answer);
  expect(answer!.querySelector('strong')?.textContent).toBe('good');
});
