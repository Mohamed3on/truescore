import { getActiveLLM } from './config';
import { addCommas, el, isComputed, npsColor, renderMarkdown, renderMarkdownInline } from './utils';
import { cacheGet, cacheSet, storeEntries, storeGet, storeSet } from './cache';
import { askTransport, summarize } from './llm';
import { loadQAs, removeQA } from './qa-history';
import { askReviews, mountAskView, type SearchAsk } from './review-ask';
import { bySupport, drawSplit, isDivided, netScore, PLAIN_PROSE, enter, fadeIn, foldAway, mountBullets, parseOrQuery, receiptsFor, smoothDrafts, writeMarkdown, type AskSearch, type SearchReviews } from '@truescore/gmaps-shared';
import type { JSONSchema7 } from 'ai';
import * as z from 'zod/mini';
import { ensureJevStyles, readAnswers, readSupport, receiptButton } from './jev';

// Rivals checked per summary, at a search and a Jev read each.
const MAX_RIVALS = 3;

// The betterAlternative rule every structured summary prompt shares (retail,
// BJJ courses, hotels), so the "Better alternative" section means the same thing
// on every site: a rival reviewers endorse over this one, never one they merely
// mention or compare. `rival` names what a rival is on that site. The model's
// own pick shows only when Jev can't check its `rivals` (see withReceipts).
export const betterAlternativeRule = (rival: string) => `betterAlternative: only if 2+ reviewers say a specific ${rival} is better than this one — they prefer it, switched to it, or recommend it instead — give its name and why they prefer it, nothing else. Merely being mentioned or compared is not enough: leave out ones reviewers call equal, only marginally different, or worse, and ones reviewers disagree about. If none clears that bar, return an empty string for this field. Never write a sentence explaining that there's no alternative; absence must be silent.

rivals: every specific ${rival} that even one of these reviews says is better than this one in that sense, most-preferred first, at most ${MAX_RIVALS} — including ones betterAlternative leaves out for too few reviewers or for disagreement, since every review naming each is read before it shows. name: its name, spelled out as reviewers who write it in full do, never starred out ("Acme Pro"); aliases: every other way reviewers write it, exactly as written ("Acme", "AcmePro"), as each is searched; why: in one line, what they say it does better ("lasts twice as long") — never who or how many say so, as the count shows beside it. An empty list if no review prefers one.`;

// Divided topics per summary, each side a point checked against the reviews.
const MAX_DIVIDED = 5;

// Each bullet takes one side: a review saying any part of a bullet counts for
// it (withReceipts), so one giving both sides ("too sweet for some, others say
// not sweet at all") counted the reviews saying the opposite too. A topic
// reviewers disagree on leaves both lists for `divided`, where its two sides are counted against
// each other ("Taste 78% · ▲124 ▼36", see withReceipts). Each side is counted
// as a bullet is, by the reviews that say it: a Stance read of the topic's name
// took a toothpaste's every happy review for praise of its "Tube".
export const DIVIDED_RULE = `divided: the topics reviewers disagree on, 2+ liking it and 2+ disliking it, the most-mentioned first, at most ${MAX_DIVIDED} — topic: the one thing both sides speak of, in a word or two and without the verdict ("Taste", not "Artificial taste"); liked: in one line, all that those who like it say of it, as praise, never a complaint or a line about nobody liking it; disliked: all that those who don't say of that same thing. A thing reviewers only complain about, however mildly some of them put it, isn't divided: it's a complaint. However few reviewers speak of it, a thing 2+ praise and 2+ complain about is divided, so check each complaint against the praise for the same thing (a fluoride level some call right and others blame); where only one reviewer takes a side, it isn't. An empty list if reviewers disagree on nothing.

Each praised or complaints bullet takes one side only, never two ("too much for some, too little for others"), a side only one reviewer takes is left out, and none is about a divided topic: everything reviewers say for or against one goes in its two lines, so a taste that divides them has no bullet in either list.`;

// Shared default summary prompt for retail product pages (Amazon, Decathlon, dm…).
// Domain-specific pages (hotels, films, BJJ courses) keep their own prompts.
export const PRODUCT_SUMMARY_PROMPT = `Analyze these product reviews. Ignore shipping, delivery, packaging, or seller issues — focus ONLY on the product itself. Skip generic praise like "great product".

Cover the recurring themes mentioned by 2+ reviewers, ranked by how often they come up. Each bullet is one concrete, specific point with enough detail to be useful — e.g. "Adhesive lifts at the edges after a few hours", not just "doesn't stick". Give the 4–6 strongest points for praised and for complaints; don't pad with weak or one-off mentions.

${DIVIDED_RULE}

${betterAlternativeRule('competing product')}

conclusion: 2–4 sentences: what most owners agree on, who it suits best or what to watch out for, and whether it's good value when reviewers mention price. Don't just restate the bullets, and don't mention what reviewers didn't say. ${PLAIN_PROSE}`;

// The prompt for the summarize widget under a search's
// matches (see summarizeMatches). The searched term is only a lens: without this
// framing a brand-name search ("Durex") on a competitor page came back as a
// review of Durex.
export const keywordSummaryPrompt = (kw: string) =>
  `These are reviews of the product on this page that mention "${kw}". This product is always the subject, never ${kw}: do not review, rate, or give a verdict on ${kw} itself. Cover what reviewers praise and complain about regarding this product where ${kw} comes up, most-mentioned first; include a point only if 2+ reviewers make it. If ${kw} is a competing product or brand, frame each point as how reviewers say this product compares to it. Ignore shipping, delivery, packaging, and seller issues.

${DIVIDED_RULE} A divided topic is never ${kw} itself: it's the one thing about it that reviewers disagree on.

conclusion: one sentence on how this product does on ${kw}. ${PLAIN_PROSE}`;

// A product's Summary and Ask read every review up to the newest this many: more
// would put hundreds of thousands of tokens into each one. An Ask on an item with
// more reaches the rest by Searching.
export const SAMPLE_MAX = 3000;

// Reviews a summary's points are checked against: the longest, as the summary
// reads them first. Past this a point's count says how many it covers.
const RECEIPT_REVIEWS = 200;

// `five` and `one`: how many of the n gave 5★ and 1★, when every one's stars are known.
type Receipt = { n: number; quotes: string[]; five?: number; one?: number };

// A review the model reads with its stars first ("5★ …", as Airbnb's are).
const starsOf = (text: string): number | null => Number(/^([1-5])★ /.exec(text)?.[1]) || null;

// How many of these reviews gave 5★ and 1★, when every one's stars are known.
const starSplit = (texts: string[]): { five: number; one: number } | null => {
  const stars = texts.map(starsOf);

  return stars.length && stars.every(Boolean) ? { five: stars.filter((n) => n === 5).length, one: stars.filter((n) => n === 1).length } : null;
};

type Rival = { name: string; aliases: string[]; why: string };

// A divided topic as the model writes it, and, once its sides are checked, the
// reviews on each. Read as far as it's written: one still streaming in has
// no sides yet.
type Divided = { topic: string; liked: string; disliked: string; likedBy?: number[]; dislikedBy?: number[]; pos?: Receipt; neg?: Receipt };

const RECEIPT = z.object({ n: z.number(), quotes: z.array(z.string()) });
const TEXT = z.catch(z.string(), '');
const CITED = z.optional(z.catch(z.array(z.number()), []));
const DIVIDED = z.catch(z.array(z.catch(z.object({ topic: TEXT, liked: TEXT, disliked: TEXT, likedBy: CITED, dislikedBy: CITED, pos: z.optional(RECEIPT), neg: z.optional(RECEIPT) }), { topic: '', liked: '', disliked: '' })), []);

const dividedOf = (summary: any): Divided[] => DIVIDED.parse(summary.divided).filter((t) => t.topic);

// The reviews naming a rival: every one of the page's when it can search them,
// else the ones in hand — not the model's sample, which may hold too few of them
// to settle it (Amazon's newest 100 held 3 of a syrup's 8 reviews naming More).
const naming = async ({ name, aliases }: Rival, reviews: string[], search?: SearchReviews): Promise<string[]> => {
  const query = [name, ...(aliases ?? [])].join(' OR ');
  const names = parseOrQuery(query);

  return (search && (await search(query, () => {}))?.texts) || reviews.filter((t) => names.some((n) => t.toLowerCase().includes(n.toLowerCase())));
};

// Jev reads each side of a divided topic on its own, so a mixed review ("hate
// that it only peaks at the end… but goosebumps") made both. One taking both
// sides is mixed, and counts for neither: `pairs` are each topic's liked and
// disliked indices among the points read.
const oneSided = (support: typeof readSupport, pairs: [number, number][]): typeof readSupport => async (points, texts) => {
  const read = await support(points, texts);

  if (!read) return read;
  // A copy: the read is cached (kept).
  const ids = [...read];

  for (const [a, b] of pairs) {
    const both = new Set(ids[a]!.filter((i) => ids[b]!.includes(i)));
    ids[a] = ids[a]!.filter((i) => !both.has(i));
    ids[b] = ids[b]!.filter((i) => !both.has(i));
  }

  return ids;
};

// The structured summary with its receipts (receiptsFor), read by Jev through
// the server's endpoints: each praise and complaint keeps how many reviews make
// it and which, one too few make is dropped before it's ever shown, and the
// better alternative is the rival most reviewers naming it would rather have,
// when the shared rule keeps one. A divided topic's two sides are points like
// any other: where enough reviews make each (isDivided) it keeps them, and
// where they don't, each side joins praised or complaints as the bullet it is.
// Unchanged, but for that, when Jev can't read them; the model's own pick
// stands when only the rivals couldn't be read.
export const withReceipts = async (parsed: any, reviews: string[], search?: SearchReviews) => {
  const texts = reviews.slice(0, RECEIPT_REVIEWS);
  const topics = dividedOf(parsed).filter((t) => t.liked && t.disliked).slice(0, MAX_DIVIDED);
  const praised: string[] = [...(parsed.praised ?? []), ...topics.map((t) => t.liked)];
  const complaints: string[] = [...(parsed.complaints ?? []), ...topics.map((t) => t.disliked)];
  const points = [...praised, ...complaints];
  const rivals: Rival[] = (parsed.rivals ?? []).filter((r: Rival) => r?.name?.trim()).slice(0, MAX_RIVALS);
  // Each divided topic's liked and disliked sides among the points.
  const [ownPraise, ownComplaints] = [parsed.praised?.length ?? 0, parsed.complaints?.length ?? 0];
  const pairs = topics.map((_, i): [number, number] => [ownPraise + i, praised.length + ownComplaints + i]);
  // Which reviews make each point, kept to read their stars.
  const reads: (number[][] | null)[] = [];

  const support = async (asked: string[], of: string[]) => {
    const ids = await oneSided(readSupport, pairs)(asked, of);
    reads.push(ids);

    return ids;
  };

  const checked = await receiptsFor(points, texts, rivals.map((r) => ({ name: r.name, texts: naming(r, reviews, search) })), { support, answers: readAnswers });

  if (!checked) return { ...parsed, praised, complaints, divided: [] };
  const receipts: Record<string, Receipt> = {};
  points.forEach((p, i) => {
    const r = checked.points[i];

    if (!r) return;
    receipts[p] = { n: r.support, quotes: r.quotes, ...starSplit(reads[0]?.[i]?.map((index) => texts[index]!) ?? []) };
  });

  const divided = topics.flatMap((t): Divided[] => {
    const [pos, neg] = [receipts[t.liked], receipts[t.disliked]];

    return pos && neg && isDivided(pos.n, neg.n) ? [{ ...t, pos, neg }] : [];
  });

  const [best] = [...(checked.alternatives ?? [])].sort((a, b) => b.support - a.support);
  const why = best && rivals.find((r) => r.name === best.name)?.why;
  const line = best ? (why ? `**${best.name}** — ${why}` : `**${best.name}**`) : '';

  if (best) receipts[line] = { n: best.support, quotes: best.quotes };
  // A point too few reviews make is dropped, and a divided topic's sides show in its row.
  const shown = (p: string) => p in receipts && !divided.some((t) => t.liked === p || t.disliked === p);

  const withChecks = {
    ...parsed,
    praised: praised.filter(shown),
    complaints: complaints.filter(shown),
    divided,
    betterAlternative: checked.alternatives ? line : parsed.betterAlternative,
    receipts,
  };

  if (reviews.length > texts.length) withChecks.receiptsOf = reviews.length;

  return withChecks;
};

// Draws one of the texts the model read as the site's review card (see
// quoteCards); null leaves it as the text.
export type RenderQuote = (text: string) => HTMLElement | null | Promise<HTMLElement | null>;

const receiptFor = (item: HTMLElement, { n, quotes }: Receipt, checkedOf: number | undefined, renderQuote: RenderQuote) =>
  receiptButton(item, n, quotes, renderQuote, checkedOf ? `Of the ${RECEIPT_REVIEWS} longest of ${checkedOf} reviews — show the ones that say this` : undefined);

// A complaint's reviews scored like the item itself: when most who raise it
// still gave 5★, it didn't spoil their stay.
// A summary checked before receipts kept their stars has them in its quotes,
// when those are all of its reviews.
const complaintScore = (receipt: Receipt): HTMLElement | null => {
  const { n, quotes } = receipt;
  const split = receipt.five != null && receipt.one != null ? { five: receipt.five, one: receipt.one } : quotes.length === n ? starSplit(quotes) : null;

  if (!split) return null;
  const { five, one } = split;
  const nps = ((five - one) / n) * 100;
  const badge = el('span', 'ars-complaint-score', `TrueScore ${addCommas(netScore(five - one, n))} (${Math.round(nps)}%)`);
  badge.style.color = npsColor(nps);
  badge.title = `Of the ${n} reviews raising this, ${five} gave 5★ and ${one} gave 1★. Net loved: 5★ minus 1★`;

  return badge;
};

// Where a summary on screen stands: being written (each bullet shows as it
// streams in), written and being checked against the reviews, or checked.
type SummaryPhase = 'writing' | 'checking' | 'checked';

// A panel's blocks join `container` in their fixed order, whichever is drawn
// first — and whether or not the panel is on the page yet (a cached summary is
// drawn before it is).
const inOrder = (container: HTMLElement, blocks: () => (HTMLElement | undefined)[]) => (node: HTMLElement) => {
  if (node.parentNode === container) return;
  const all = blocks();
  container.insertBefore(node, all.slice(all.indexOf(node) + 1).find((other) => other?.parentNode === container) ?? null);
};

const sectionOf = (type: string, title: string) => {
  const section = el('div', `ars-section ars-section--${type}`);
  section.appendChild(el('div', 'ars-section-title', title));

  return section;
};

// A divided topic's row (gmaps-shared drawSplit), each count opening its side's reviews.
const splitRow = (row: HTMLElement, t: Divided, checkedOf: number | undefined, renderQuote: RenderQuote) =>
  drawSplit(row, { ...t, pos: t.pos?.n, neg: t.neg?.n }, renderMarkdownInline, (side, n, label, say) =>
    receiptButton(row, n, t[side]!.quotes, renderQuote, `${checkedOf ? `Of the ${RECEIPT_REVIEWS} longest of ${checkedOf} reviews — show` : 'Show'} the ${n} that ${say}`, label, side === 'pos' ? t.liked : t.disliked));

// A bullet list as a summary holds it, streaming or cached: its strings, with
// whatever else (an entry still being written, no list yet) read as none.
const BULLET_TEXTS = z.catch(z.array(z.catch(z.string(), '')), []);

// A summary drawn into `container` and redrawn in place: its praise and
// complaints are bullet lists drawn as they stream in (gmaps-shared
// summary-draw), and the verdict, written last but shown first, holds its
// place. Drawing a checked summary straight away (a cached one) builds it at
// once, with nothing moving.
const mountStructuredSummary = (container: HTMLElement, renderQuote: RenderQuote) => {
  container.textContent = '';
  const conclusion = el('div', 'ars-conclusion');
  let receiptsOf: number | undefined;

  const listOf = (type: string, title: string) => {
    const section = sectionOf(type, title);

    const bullets = mountBullets<{ text: string; receipt?: Receipt }>(section, (b) => b.text, () => el('div', 'ars-section-item'), (row, b) => {
      renderMarkdownInline(row, b.text);

      if (!b.receipt) return;
      row.appendChild(receiptFor(row, b.receipt, receiptsOf, renderQuote));
      const score = type === 'complaints' && complaintScore(b.receipt);

      if (score) row.appendChild(score);
    });

    return { section, bullets };
  };

  const lists = [listOf('praised', '\u25B3 Universally praised'), listOf('complaints', '\u25BD Common complaints')] as const;
  const split = sectionOf('divided', '\u25C7 Reviewers split');
  const topics = mountBullets<Divided>(split, (t) => t.topic, () => el('div', 'ars-split'), (row, t) => splitRow(row, t, receiptsOf, renderQuote));
  let alt: HTMLElement | undefined;
  let streamed = false;
  const show = inOrder(container, () => [conclusion, lists[0].section, split, lists[1].section, alt]);

  const drawConclusion = (text: string | undefined, phase: SummaryPhase) => {
    if (text) {
      conclusion.classList.remove('ars-conclusion-wait');
      writeMarkdown(conclusion, text, renderMarkdown);
      show(conclusion);
    } else if (phase === 'writing') {
      if (!conclusion.classList.contains('ars-conclusion-wait')) {
        conclusion.classList.add('ars-conclusion-wait');
        conclusion.replaceChildren(el('span'), el('span'), el('span'));
      }

      show(conclusion);
    } else conclusion.remove();
  };

  return (summary: any, phase: SummaryPhase = 'checked') => {
    const written = [summary.praised, summary.complaints].map((list) => BULLET_TEXTS.parse(list).filter(Boolean));
    container.setAttribute('aria-busy', String(phase !== 'checked'));
    drawConclusion(summary.conclusion, phase);
    const { receipts, betterAlternative } = summary;
    receiptsOf = summary.receiptsOf;

    for (const [i, { section, bullets }] of lists.entries()) {
      if (phase !== 'checked') {
        streamed = true;
        bullets.draft(written[i]!.map((text) => ({ text })));

        if (written[i]!.length) show(section);
        continue;
      }

      // Most-backed first once checked.
      const ordered = receipts ? bySupport(written[i]!.map((text) => ({ text, support: receipts[text]?.n }))).map((x) => x.text) : written[i]!;
      void bullets.settle(ordered.map((text) => ({ text, receipt: receipts?.[text] })));

      if (ordered.length) show(section);
      else void foldAway(section);
    }

    const divided = dividedOf(summary);

    if (phase !== 'checked') topics.draft(divided);
    // Only a topic whose two sides were counted is shown as divided.
    else void topics.settle(divided.filter((t) => t.pos && t.neg));

    if (divided.some((t) => phase !== 'checked' || (t.pos && t.neg))) show(split);
    else void foldAway(split);

    if (phase !== 'checked' || !betterAlternative) return;
    alt = sectionOf('alt', '\u21C4 Better alternative');
    const item = alt.appendChild(el('div', 'ars-section-item'));
    renderMarkdownInline(item, betterAlternative);

    // Its count spans every review naming it, not the longest RECEIPT_REVIEWS.
    if (receipts?.[betterAlternative]) item.appendChild(receiptFor(item, receipts[betterAlternative], undefined, renderQuote));

    if (streamed) alt.classList.add('ars-arrive');
    show(alt);
  };
};

export const renderStructuredSummary = (container: HTMLElement, summary: any, renderQuote: RenderQuote) =>
  mountStructuredSummary(container, renderQuote)(summary);

const SUMMARY_SCHEMA = {
  type: 'object' as const,
  // Written in the order the panel shows them, so a streamed summary fills in
  // top to bottom (the conclusion, shown first, holds its place till last).
  properties: {
    praised: { type: 'array' as const, items: { type: 'string' as const } },
    complaints: { type: 'array' as const, items: { type: 'string' as const } },
    conclusion: { type: 'string' as const },
    betterAlternative: { type: 'string' as const },
    rivals: {
      type: 'array' as const,
      items: {
        type: 'object' as const,
        properties: { name: { type: 'string' as const }, aliases: { type: 'array' as const, items: { type: 'string' as const } }, why: { type: 'string' as const } },
        required: ['name', 'aliases', 'why'],
        additionalProperties: false,
      },
    },
  },
  required: ['praised', 'complaints', 'conclusion', 'betterAlternative', 'rivals'],
  additionalProperties: false,
};

// SUMMARY_SCHEMA with the divided topics DIVIDED_RULE asks for, written first:
// written after praised, their sides were in both lists already.
const DIVIDED_SUMMARY_SCHEMA = (() => {
  const text = { type: 'string' as const };

  return {
    ...SUMMARY_SCHEMA,
    properties: {
      divided: { type: 'array' as const, items: { type: 'object' as const, properties: { topic: text, liked: text, disliked: text }, required: ['topic', 'liked', 'disliked'], additionalProperties: false } },
      ...SUMMARY_SCHEMA.properties,
    },
    required: ['divided', ...SUMMARY_SCHEMA.required],
  };
})();

// A prompt that asks for divided topics gets the schema that holds them.
const schemaFor = (prompt: string) => (prompt.includes(DIVIDED_RULE) ? DIVIDED_SUMMARY_SCHEMA : SUMMARY_SCHEMA);

// Reference material (e.g. a course's volume/chapter breakdown) appended to
// both the structured-summary prompt and every Ask, so questions can map vague
// reviewer mentions to specific named sections too — not just the summary.
export const withContext = (prompt: string, context?: string) => (context ? `${prompt}\n\n${context}` : prompt);

// One pass over the reviews on the popup's model: free-form text for a null
// schema, else an object matching it, streamed to `onPartial` (see llm.ts).
export const llmSummarize = (reviewTexts: string[], prompt: string, schema: JSONSchema7 | null = schemaFor(prompt), onPartial?: (partial: any) => void): Promise<any> =>
  summarize(reviewTexts, prompt, schema, onPartial);

// Rewrites the answer already there, so a streamed one grows in place.
export const renderFreeFormAnswer = (container: HTMLElement, text: string) => {
  let answer = container.querySelector<HTMLElement>(':scope > .ars-answer');

  if (!answer) container.replaceChildren((answer = el('div', 'ars-answer')));
  writeMarkdown(answer, text, renderMarkdown);
};

const QUESTION_PROMPT = `Answer this question using ONLY evidence from the product reviews below. Quote or paraphrase the most concrete details. If reviewers disagree, surface the tension. Be direct and practical.`;

interface AlternateEntry { key: string; meta: any; ts: number }

interface AlternatesConfig {
  prefix: string;
  decode: (entry: AlternateEntry) => { label: string; onSelect: () => void } | null;
}

interface SummarizeWidgetOpts {
  wrapper: HTMLElement;
  cacheKey: string;
  summaryPrompt: string;
  fetchReviews: () => Promise<string[]>;
  questionPlaceholder?: string;
  questionPrompt?: string;
  context?: string;
  cacheMeta?: any;
  alternates?: AlternatesConfig;
  // Summarize on landing when nothing is cached — or once the promise says to,
  // for a panel that may yet be replaced before it should spend a model call.
  autoSummarize?: boolean | Promise<boolean>;
  // Lets an Ask Search every review before it answers; without it an Ask is
  // one pass over fetchReviews.
  searchAsk?: SearchAsk;
  // Draws one of fetchReviews' texts as the site's review card, for a summary
  // point's receipts.
  renderQuote: RenderQuote;
}

const collectAlternates = async (prefix: string, currentKey: string): Promise<AlternateEntry[]> =>
  (await storeEntries(prefix))
    .flatMap(([key, v]) => (key !== currentKey && v?.parsed ? [{ key, ts: v.ts || 0, meta: v.meta ?? null }] : []))
    .sort((a, b) => b.ts - a.ts);

const renderAlternatesRow = async (config: AlternatesConfig, currentKey: string): Promise<HTMLElement | null> => {
  const decoded = (await collectAlternates(config.prefix, currentKey))
    .map((entry) => config.decode(entry))
    .filter((d): d is { label: string; onSelect: () => void } => d !== null);

  if (!decoded.length) return null;
  const row = el('div', 'ars-alternates');
  row.appendChild(el('span', 'ars-alternates-label', 'Also cached'));

  for (const item of decoded) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'ars-alternate';
    chip.textContent = item.label;
    chip.addEventListener('click', item.onSelect);
    row.appendChild(chip);
  }

  return row;
};

export const buildSummarizeWidget = ({
  wrapper,
  cacheKey,
  summaryPrompt,
  fetchReviews,
  questionPlaceholder = 'Ask about this product\u2026',
  questionPrompt = QUESTION_PROMPT,
  context,
  cacheMeta,
  alternates,
  autoSummarize,
  searchAsk,
  renderQuote,
}: SummarizeWidgetOpts) => {
  const questionRow = document.createElement('div');
  questionRow.className = 'ars-question-row';
  const questionInput = document.createElement('input');
  questionInput.type = 'text';
  questionInput.placeholder = questionPlaceholder;
  questionInput.setAttribute('aria-label', questionPlaceholder);
  questionInput.className = 'ars-question-input';
  // An × inside the box while it holds text; emptying the box clears the answer.
  const questionField = el('span', 'ars-question-field');
  // SAFETY: el('button') creates a <button>.
  const clearBtn = el('button', 'ars-question-clear') as HTMLButtonElement;
  clearBtn.type = 'button';
  clearBtn.title = 'Clear question';
  clearBtn.setAttribute('aria-label', 'Clear question');
  clearBtn.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  clearBtn.addEventListener('click', () => {
    questionInput.value = '';
    questionInput.dispatchEvent(new Event('input'));
    questionInput.focus();
  });
  questionField.append(questionInput, clearBtn);
  questionRow.appendChild(questionField);
  wrapper.appendChild(questionRow);

  const summarizeBtn = document.createElement('button');
  summarizeBtn.className = 'ars-summarize-btn';

  // "Summarized on …" + Re-summarize. Shown only while the panel holds the
  // structured summary — never beside a Q&A answer, where "Re-summarize" would
  // be the wrong label and the wrong action.
  const dateRow = el('div', 'ars-summary-meta');
  dateRow.style.display = 'none';
  const dateLabel = el('div', 'ars-summary-date');
  const RESUMMARIZE_LABEL = '\u21BB Re-summarize';
  const reBtn = document.createElement('button');
  reBtn.className = 'ars-resummarize-btn';
  reBtn.textContent = RESUMMARIZE_LABEL;
  reBtn.addEventListener('click', () => runSummary(reBtn));
  dateRow.append(dateLabel, reBtn);

  const summaryPanel = document.createElement('div');
  summaryPanel.className = 'ars-summary-panel';
  summaryPanel.style.display = 'none';

  // What summaryPanel currently shows, so the controls stay honest: the date row
  // belongs to a summary, the Ask button to a question.
  let panelMode: 'none' | 'summary' | 'answer' = 'none';
  let summaryTs = 0;
  // The stored summary ({ parsed, ts, meta }), once read or written.
  let saved: { parsed: any; ts: number; meta?: any } | null = null;

  const syncControls = () => {
    const asking = !!questionInput.value.trim();
    summarizeBtn.textContent = asking ? 'Ask' : '\u2726 Summarize Reviews';
    // Hide the redundant Summarize button only once the summary is on screen.
    summarizeBtn.style.display = !asking && panelMode === 'summary' ? 'none' : '';
    const showDate = !asking && panelMode === 'summary';
    dateRow.style.display = showDate ? '' : 'none';

    if (showDate) {
      dateLabel.textContent = `Summarized on ${new Date(summaryTs).toLocaleDateString()}`;
      reBtn.style.display = '';
    }
  };

  const loadReviews = async () => {
    const reviews = [...await fetchReviews()];

    if (!reviews.length) throw new Error('No reviews found');
    reviews.sort((a, b) => b.length - a.length);

    return reviews;
  };

  const runSummary = async (btn: HTMLButtonElement) => {
    btn.disabled = true;
    btn.textContent = '\u23F3 Fetching reviews\u2026';

    try {
      const reviews = await loadReviews();
      btn.textContent = '\u23F3 Summarizing\u2026';
      // It shows as it's written, its points dim until they're checked
      // against the reviews.
      const draw = mountStructuredSummary(summaryPanel, renderQuote);
      void draw({}, 'writing');
      summaryPanel.style.display = 'block';
      const summary = await llmSummarize(reviews, withContext(summaryPrompt, context), undefined, (partial) => draw(partial, 'writing'));
      btn.textContent = '\u23F3 Checking it against the reviews\u2026';
      void draw(summary, 'checking');
      const parsed = await withReceipts(summary, reviews, searchAsk?.search);
      summaryTs = Date.now();
      saved = { parsed, ts: summaryTs, meta: cacheMeta };
      void storeSet(cacheKey, saved);

      void draw(parsed);
      panelMode = 'summary';
    } catch (e: any) {
      summaryPanel.textContent = `Error: ${e.message}`;
      summaryPanel.removeAttribute('aria-busy');
      summaryPanel.style.display = 'block';
    } finally {
      btn.disabled = false;

      // syncControls relabels the Summarize button only; without this the
      // Re-summarize button keeps the progress label it wore during the run.
      if (btn === reBtn) btn.textContent = RESUMMARIZE_LABEL;
      syncControls();
    }
  };

  // An Answer in the panel, under the Searches that reached it.
  const showAnswer = (text: string, searches: AskSearch[] = []) => {
    mountAskView(summaryPanel, 'ars-answer', searchAsk?.open)({ searches, text, done: true });
    summaryPanel.style.display = 'block';
    panelMode = 'answer';
  };

  const runAsk = async (btn: HTMLButtonElement, question: string) => {
    try {
      await askReviews({
        question, search: searchAsk?.search, qaKey: cacheKey,
        live: () => summaryPanel.isConnected,
        transport: async (canSearch) => {
          btn.disabled = true;
          btn.textContent = '\u23F3 Fetching reviews\u2026';
          const reviews = await loadReviews();
          btn.textContent = '\u23F3 Asking\u2026';

          return askTransport(withContext(questionPrompt, context), reviews, canSearch);
        },
        mount: (reads) => {
          summaryPanel.style.display = 'block';
          panelMode = 'answer';

          return mountAskView(summaryPanel, 'ars-answer', searchAsk?.open, reads);
        },
      });
      void renderQAHistory();
    } catch (e: any) {
      summaryPanel.textContent = `Error: ${e.message}`;
      summaryPanel.style.display = 'block';
    } finally {
      btn.disabled = false;
      syncControls();
    }
  };

  // The cached summary in the panel, or an empty panel when there's none.
  const showCachedSummary = () => {
    if (saved?.parsed) {
      summaryTs = saved.ts;
      renderStructuredSummary(summaryPanel, saved.parsed, renderQuote);
      summaryPanel.style.display = 'block';
      panelMode = 'summary';
    } else {
      summaryPanel.textContent = '';
      summaryPanel.style.display = 'none';
      panelMode = 'none';
    }
  };

  // An emptied question box, or a removed question, takes its answer with it.
  const clearAnswer = () => {
    if (panelMode === 'answer') showCachedSummary();
  };

  const qaHistoryRow = el('div', 'ars-alternates ars-qa-history');
  qaHistoryRow.style.display = 'none';

  const renderQAHistory = async () => {
    const items = await loadQAs(cacheKey);
    qaHistoryRow.textContent = '';

    if (!items.length) {
      qaHistoryRow.style.display = 'none';

      return;
    }

    qaHistoryRow.style.display = '';
    qaHistoryRow.appendChild(el('span', 'ars-alternates-label', 'Recent questions'));

    for (const item of items) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ars-alternate ars-qa-chip';
      chip.title = item.q;
      const text = el('span', 'ars-qa-chip-text', item.q);
      const remove = el('span', 'ars-qa-chip-remove', '×');
      remove.title = 'Remove';
      remove.addEventListener('click', async (e) => {
        e.stopPropagation();

        if (questionInput.value.trim() === item.q) {
          questionInput.value = '';
          clearAnswer();
          syncControls();
        }

        await removeQA(cacheKey, item.q);
        void renderQAHistory();
      });
      chip.appendChild(text);
      chip.appendChild(remove);
      chip.addEventListener('click', () => {
        questionInput.value = item.q;
        showAnswer(item.a, item.searches);
        syncControls();
      });
      qaHistoryRow.appendChild(chip);
    }
  };

  questionInput.addEventListener('input', () => {
    if (!questionInput.value.trim()) clearAnswer();
    syncControls();
  });
  questionInput.addEventListener('keydown', (e) => {
    // An empty box asks nothing: Enter never stands in for the Summarize button.
    if (e.key === 'Enter' && questionInput.value.trim()) summarizeBtn.click();
  });
  summarizeBtn.addEventListener('click', () => {
    const question = questionInput.value.trim();

    if (question) runAsk(summarizeBtn, question);
    else runSummary(summarizeBtn);
  });
  questionRow.appendChild(summarizeBtn);

  // The reviews as the model reads them, under the page's title and URL, to
  // paste into another tool: a quiet icon closing the Ask row, a check once copied.
  const COPY_ICON = '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/>';
  // SAFETY: el('button') creates a <button>.
  const copyBtn = el('button', 'ars-copy-btn') as HTMLButtonElement;
  copyBtn.type = 'button';

  const showCopy = (state: 'idle' | 'copied' | 'failed', label: string) => {
    copyBtn.dataset.state = state;
    copyBtn.title = label;
    copyBtn.setAttribute('aria-label', label);
    copyBtn.innerHTML = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${state === 'copied' ? '<path d="M3.5 8.5l3 3 6-7"/>' : COPY_ICON}</svg>`;
  };

  showCopy('idle', 'Copy reviews');
  let copyReset: ReturnType<typeof setTimeout> | undefined;
  copyBtn.addEventListener('click', async () => {
    clearTimeout(copyReset);
    copyBtn.disabled = true;

    try {
      const reviews = await loadReviews();
      await navigator.clipboard.writeText(`${document.title}\n${location.href}\n\n${reviews.join('\n---\n')}`);
      showCopy('copied', `Copied ${addCommas(reviews.length)} reviews`);
    } catch (e: any) {
      showCopy('failed', `Couldn't copy: ${e.message}`);
    } finally {
      copyBtn.disabled = false;
      copyReset = setTimeout(() => showCopy('idle', 'Copy reviews'), 2000);
    }
  });
  questionRow.appendChild(copyBtn);

  showCachedSummary();

  wrapper.appendChild(dateRow);
  wrapper.appendChild(summaryPanel);
  wrapper.appendChild(qaHistoryRow);
  void renderQAHistory();
  syncControls();

  // The stored summary lands after the widget is drawn; a summary or Answer the
  // user started meanwhile keeps the panel.
  const savedLoaded = storeGet(cacheKey).then((stored) => {
    if (!stored?.parsed || saved) return;
    saved = stored;

    if (panelMode !== 'none' || summaryPanel.style.display !== 'none') return;
    showCachedSummary();
    syncControls();
  });

  if (alternates) void renderAlternatesRow(alternates, cacheKey).then((row) => row && wrapper.appendChild(row));

  // Auto-summarize on landing — skip silently if a summary is already cached
  // or the active provider has no key (the manual button stays available either way).
  if (autoSummarize) {
    void Promise.all([autoSummarize, savedLoaded]).then(async ([go]) => {
      if (go && !saved?.parsed && (await getActiveLLM()).key && !questionInput.value.trim()) summarizeBtn.click();
    });
  }
};

// The full summarize widget under a search's matches (buildSearchSection's
// mountSummarize): a summary of them and an Ask about them, cached per query
// under `cacheKey`, its receipts drawn as the matches' cards.
export const summarizeMatches = (cacheKey: string, opts: Pick<SummarizeWidgetOpts, 'context' | 'searchAsk'> = {}) =>
  (wrapper: HTMLElement, query: string, texts: string[], renderQuote: RenderQuote) => buildSummarizeWidget({
    wrapper,
    cacheKey: `${cacheKey}-kw-${query.toLowerCase()}`,
    summaryPrompt: keywordSummaryPrompt(query),
    fetchReviews: async () => texts,
    questionPlaceholder: `Ask about “${query}” reviews…`,
    renderQuote,
    ...opts,
  });

// What a book's or film's reviewers disagree on, as DIVIDED_RULE asks it of a
// product's. A one-line point "for some" hid how many stood on each side and
// what the others said. Each side is counted by the reviews the model cites for
// it (withMediaReceipts): Jev, asked whether a review makes a side's line, took
// in reviews praising the grief for liking Hamnet's slow pace.
const MEDIA_DIVIDED_RULE = `divided: the things reviewers disagree on, 2+ liking it and 2+ disliking it, the most-mentioned first, at most ${MAX_DIVIDED} — topic: the thing both sides speak of, in a few words and without the verdict ("The pacing", not "The slow pacing"); liked: what those who like it say of the topic itself, as one short claim that names it ("The slow pace is absorbing"); disliked: the same for those who don't ("The slow pace is boring"). Each line is that one claim and nothing else — not what the topic leads to, or another thing reviewers like or fault ("…until the ending lands", "…earns the finale"). likedBy and dislikedBy: the number (#) of every review that says that side's claim about the topic, and no other: not one praising or faulting something else, however near. A review on both sides is in neither. A thing reviewers only praise or only fault isn't divided. An empty list if reviewers disagree on nothing.

Each point takes one side only, never both ("drags for some, though most…"), and none is about a divided topic.`;

// A book's or film's summary: a verdict, then the points the most reviewers
// make, each loved or disliked, and the things they're divided on. A kind no
// common point falls under has none, so a film everyone loves shows no
// complaints and one everyone pans no praise. Each point is written before it's
// judged: with `sentiment` first, the mark led and the text followed (a pan's
// five complaints came out "loved"). `divided` is written first, so its sides
// stay out of the points.
export const MEDIA_SUMMARY_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    verdict: { type: 'string', description: 'One sentence: how strongly reviewers recommend it, and to whom.' },
    divided: {
      type: 'array',
      items: {
        type: 'object',
        properties: { topic: { type: 'string' }, liked: { type: 'string' }, likedBy: { type: 'array', items: { type: 'integer' } }, disliked: { type: 'string' }, dislikedBy: { type: 'array', items: { type: 'integer' } } },
        required: ['topic', 'liked', 'likedBy', 'disliked', 'dislikedBy'],
        additionalProperties: false,
      },
    },
    points: {
      type: 'array',
      description: 'The most common points, most-made first.',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The thing in **bold**, then its effect in a short sentence.' },
          sentiment: { type: 'string', enum: ['loved', 'disliked'], description: 'Whether the point is praise (loved) or a complaint (disliked).' },
        },
        required: ['text', 'sentiment'],
        additionalProperties: false,
      },
    },
  },
  required: ['verdict', 'divided', 'points'],
  additionalProperties: false,
};

// A point's sentiment as MEDIA_SUMMARY_SCHEMA allows it, or as a summary cached
// before divided topics wrote it; one still streaming in is none of these yet.
const MEDIA_SENTIMENT = z.enum(['loved', 'disliked', 'divided']);

type MediaPoint = { text: string; sentiment: string; receipt?: Receipt };

// The reviews the model cites for a side of a divided topic (#n, from 1), less
// any it cites for the other too; none unless 2+ are left.
const citedFor = (reviews: string[], by: number[] = [], other: number[] = []): Receipt | undefined => {
  const ids = [...new Set(by)].filter((n) => reviews[n - 1] && !other.includes(n));

  return ids.length >= 2 ? { n: ids.length, quotes: ids.map((n) => reviews[n - 1]!) } : undefined;
};

// The media summary with its receipts, as withReceipts does a product's: each
// point keeps how many reviews make it and which by Jev's read (one too few make
// stays, uncounted, as does every point when Jev can't read them), and a divided
// topic keeps its sides, counted by the reviews cited for each, where enough
// take each (isDivided); where they don't, each side stands as a point of its own.
const withMediaReceipts = async (parsed: any, reviews: string[]) => {
  const texts = reviews.slice(0, RECEIPT_REVIEWS);
  const topics = dividedOf(parsed).filter((t) => t.liked && t.disliked).slice(0, MAX_DIVIDED);
  const points: MediaPoint[] = (Array.isArray(parsed.points) ? parsed.points : []).filter((p: any) => p?.text && MEDIA_SENTIMENT.safeParse(p.sentiment).success);
  const checked = await receiptsFor(points.map((p) => p.text), texts, [], { support: readSupport, answers: readAnswers });

  const receiptOf = (i: number): Receipt | undefined => {
    const r = checked?.points[i];

    return r ? { n: r.support, quotes: r.quotes } : undefined;
  };

  const backed = (p: MediaPoint, receipt: Receipt | undefined): MediaPoint[] => (receipt ? [{ ...p, receipt }] : []);
  // A point Jev finds in too few reviews stays, uncounted: on one-line film
  // reviews its read missed most points 2–5 reviewers made (probed 2026-10-16).
  const kept = points.map((p, i): MediaPoint => backed(p, receiptOf(i))[0] ?? p);
  const divided: Divided[] = [];

  topics.forEach((t) => {
    const [pos, neg] = [citedFor(reviews, t.likedBy, t.dislikedBy), citedFor(reviews, t.dislikedBy, t.likedBy)];

    if (pos && neg && isDivided(pos.n, neg.n)) divided.push({ ...t, pos, neg });
    else kept.push(...backed({ text: `**${t.topic}**: ${t.liked}`, sentiment: 'loved' }, pos), ...backed({ text: `**${t.topic}**: ${t.disliked}`, sentiment: 'disliked' }, neg));
  });

  // Most-backed first, so the kind the most reviews make leads too; uncounted last.
  const withChecks: any = { ...parsed, points: kept.sort((a, b) => (b.receipt?.n ?? 0) - (a.receipt?.n ?? 0)), divided };

  if (reviews.length > texts.length) withChecks.receiptsOf = reviews.length;

  return withChecks;
};

// The stance marks reviews already carry (STANCE_MARKS' ▲ ▼ ●), drawn so the
// three match in size and centre on a point's first line.
const MEDIA_MARKS = {
  loved: { label: 'Loved', glyph: '<path d="M4 .5 8 7.5H0z"/>' },
  disliked: { label: 'Didn’t enjoy', glyph: '<path d="M0 .5h8L4 7.5z"/>' },
  divided: { label: 'Divided', glyph: '<circle cx="4" cy="4" r="3"/>' },
} satisfies Record<z.infer<typeof MEDIA_SENTIMENT>, { label: string; glyph: string }>;

interface MediaSummaryOpts {
  anchor: Element;
  classPrefix: string;
  heading: string;
  // Or built from the fetched reviews, for a rule that only fits some of them.
  summaryPrompt: string | ((texts: string[]) => string);
  summaryCacheKey: string | null;
  summaryTtl: number;
  fetchReviews: () => Promise<string[]>;
  initialButtonLabel: string;
  ask?: { placeholder: string; questionPrompt: string; qaCacheKey: string | null };
  // As on buildSummarizeWidget: lets the Ask Search every review first.
  searchAsk?: SearchAsk;
  // A receipt quote as the site review card (quoteCards); its bare text without one.
  renderQuote?: RenderQuote;
}

// Shared summary + Q&A panel for media-review sites (Goodreads books, Letterboxd
// films): a verdict and stance-marked points (MEDIA_SUMMARY_SCHEMA), the cached
// summary restored once it is read, and an optional
// free-form Ask with cached recent-question chips. Styled entirely by the host
// via `classPrefix` (each site ships its own CSS using the same suffixes). This
// is the editorial counterpart to buildSummarizeWidget (the retail praised/
// complaints product widget with hardcoded ars-* styling); both share the
// llmSummarize, the rate limit (llm.ts) and the Ask run (review-ask.ts).
export const buildMediaSummary = ({
  anchor,
  classPrefix: p,
  heading,
  summaryPrompt,
  summaryCacheKey,
  summaryTtl,
  fetchReviews,
  initialButtonLabel,
  ask,
  searchAsk,
  renderQuote = () => null,
}: MediaSummaryOpts): HTMLElement => {
  const section = el('section', p);
  const head = el('div', `${p}-head`);
  head.append(el('h3', `${p}-header`, heading));
  const relink = el('span', `${p}-relink`, '↻ Re-summarize');
  relink.style.display = 'none';
  relink.addEventListener('click', () => runSummary());
  head.append(relink);

  const askRow = el('div', `${p}-ask`);
  let input: HTMLInputElement | null = null;

  if (ask) {
    input = document.createElement('input');
    input.type = 'text';
    input.className = `${p}-input`;
    input.placeholder = ask.placeholder;
    askRow.append(input);
  }

  // SAFETY: el('button') creates a <button>.
  const btn = el('button', `${p}-btn`) as HTMLButtonElement;
  askRow.append(btn);

  const body = el('div', `${p}-body`);
  body.style.display = 'none';
  const qaRow = ask ? el('div', `${p}-qa`) : null;

  if (qaRow) qaRow.style.display = 'none';

  section.append(head, askRow, body);

  if (qaRow) section.append(qaRow);
  anchor.parentNode!.insertBefore(section, anchor.nextSibling);

  let showingSummary = false;

  // The summary drawn into `body`, redrawn in place as it streams: the verdict
  // leads, unlabelled, and the marks stand in for section labels, so a kind
  // with no points takes no room. Points are grouped by sentiment, the kind the
  // most-made point has first; asked to order them so, the model mislabelled
  // points to fit the groups. A point joins once its sentiment (written after
  // it) arrives, straight into its group, so none moves once shown.
  // A cached one draws at once; only a streamed one fades in and rises row by row.
  const mountMediaSummary = (animate = true) => {
    const verdict = el('div', `${p}-verdict ${p}-text`);
    const list = el('ul', `${p}-points`);
    const texts = new Map<number, HTMLElement>();
    const kinds: string[] = [];
    let started = false;
    let splits = false;

    const markOf = (li: HTMLElement, sentiment: z.infer<typeof MEDIA_SENTIMENT>) => {
      const mark = MEDIA_MARKS[sentiment];
      const m = li.appendChild(el('span', `${p}-mark`));
      m.setAttribute('role', 'img');
      m.setAttribute('aria-label', mark.label);
      m.title = mark.label;
      m.innerHTML = `<svg viewBox="0 0 8 8" width="8" height="8" fill="currentColor" aria-hidden="true">${mark.glyph}</svg>`;
    };

    return (data: any) => {
      const value = String(data?.verdict ?? '').trim();
      const points: any[] = Array.isArray(data?.points) ? data.points : [];

      if (!value && !points.length) return;

      // The progress note gives way to the first words.
      if (!started) {
        body.replaceChildren(verdict, list);
        body.style.display = 'block';

        if (animate) fadeIn(body);
        started = true;
      }

      writeMarkdown(verdict, value, renderMarkdownInline);
      points.forEach((point, i) => {
        const sentiment = MEDIA_SENTIMENT.safeParse(point?.sentiment);

        if (!sentiment.success) return;

        if (!texts.has(i)) {
          if (!kinds.includes(point.sentiment)) kinds.push(point.sentiment);
          const li = el('li', `${p}-point`);
          li.dataset.sentiment = point.sentiment;
          markOf(li, sentiment.data);
          texts.set(i, li.appendChild(el('span', `${p}-text`)));
          const kind = kinds.indexOf(point.sentiment);
          list.insertBefore(li, [...list.children].find((c) => kinds.indexOf(c.getAttribute('data-sentiment') ?? '') > kind) ?? null);

          if (animate) enter(li, '1');
        }

        // Only some providers write the sentiment last; with it first, the text is still coming.
        const text = texts.get(i)!;
        writeMarkdown(text, String(point.text ?? '').trim(), renderMarkdownInline);

        if (point.receipt && !text.querySelector('.ars-receipt')) text.appendChild(receiptFor(text, point.receipt, data.receiptsOf, renderQuote));
      });

      // A checked summary's divided topics (a streaming one's aren't drawn: one
      // its reviews don't split on becomes points), after every point.
      const topics = dividedOf(data);

      if (!splits && topics.length) {
        splits = true;
        ensureJevStyles();

        for (const t of topics) {
          const li = list.appendChild(el('li', `${p}-point`));
          li.dataset.sentiment = 'divided';
          markOf(li, 'divided');
          splitRow(li.appendChild(el('div', `${p}-text ars-split ts-media-split`)), t, data.receiptsOf, renderQuote);
        }
      }
    };
  };

  const renderMediaSummary = (data: any) => mountMediaSummary(false)(data);

  const renderAnswer = (text: string, searches: AskSearch[] = []) => {
    mountAskView(body, `${p}-text`, searchAsk?.open)({ searches, text, done: true });
    body.style.display = 'block';
  };

  const note = (cls: string, msg: string) => {
    body.textContent = '';
    body.append(el('div', cls, msg));
    body.style.display = 'block';
  };

  const syncBtn = () => {
    const asking = !!input?.value.trim();
    btn.textContent = asking ? 'Ask' : initialButtonLabel;
    const showControls = !asking && showingSummary;
    btn.style.display = showControls ? 'none' : '';
    relink.style.display = showControls ? '' : 'none';
  };

  const runSummary = async () => {
    btn.disabled = true;
    note(`${p}-progress`, '⏳ Reading reviews…');

    try {
      const texts = await fetchReviews();

      if (!texts.length) throw new Error('No written reviews found yet.');
      note(`${p}-progress`, '✦ Summarizing…');
      // Each point shows as it's written, flowing in a frame at a time: the
      // partials come in bursts, a few at once after a stall of up to ~300ms.
      const draw = mountMediaSummary();

      const drafts = smoothDrafts<any>(draw, (shown, target, grow) => ({
        verdict: grow(shown?.verdict, String(target?.verdict ?? '')),
        points: (Array.isArray(target?.points) ? target.points : []).map((point: any, i: number) => ({ ...point, text: grow(shown?.points?.[i]?.text, String(point?.text ?? '')) })),
      }));

      const prompt = `${isComputed(summaryPrompt) ? summaryPrompt(texts) : summaryPrompt}\n\n${MEDIA_DIVIDED_RULE}`;
      // Numbered, for the divided topics to cite (MEDIA_DIVIDED_RULE).
      const written = await llmSummarize(texts.map((t, i) => `#${i + 1} ${t}`), prompt, MEDIA_SUMMARY_SCHEMA, drafts.push).finally(drafts.stop);
      draw(written);
      // Redrawn whole once checked: points drop or reorder, and the splits join.
      body.setAttribute('aria-busy', 'true');
      const data = await withMediaReceipts(written, texts).finally(() => body.removeAttribute('aria-busy'));

      if (summaryCacheKey) cacheSet(summaryCacheKey, data);
      renderMediaSummary(data);
      showingSummary = true;
    } catch (e: any) {
      note(`${p}-error`, e.message);
    } finally {
      btn.disabled = false;
      syncBtn();
    }
  };

  const renderQA = async () => {
    if (!qaRow || !ask) return;
    const items = ask.qaCacheKey ? await loadQAs(ask.qaCacheKey) : [];
    qaRow.textContent = '';

    if (!items.length) {
      qaRow.style.display = 'none';

      return;
    }

    qaRow.style.display = 'flex';
    qaRow.append(el('span', `${p}-qa-label`, 'Recent questions'));

    for (const item of items) {
      // SAFETY: el('button') creates a <button>.
      const chip = el('button', `${p}-qa-chip`, item.q) as HTMLButtonElement;
      chip.title = item.q;
      chip.addEventListener('click', () => {
        if (input) input.value = item.q;
        renderAnswer(item.a, item.searches);
        showingSummary = false;
        syncBtn();
      });
      qaRow.append(chip);
    }
  };

  const runAsk = async (question: string) => {
    if (!ask) return;

    try {
      await askReviews({
        question, search: searchAsk?.search, qaKey: ask.qaCacheKey,
        live: () => body.isConnected,
        transport: async (canSearch) => {
          btn.disabled = true;
          note(`${p}-progress`, '⏳ Reading reviews…');
          const texts = await fetchReviews();

          if (!texts.length) throw new Error('No written reviews found yet.');

          return askTransport(ask.questionPrompt, texts, canSearch);
        },
        mount: (reads) => {
          body.style.display = 'block';

          return mountAskView(body, `${p}-text`, searchAsk?.open, reads);
        },
      });
      showingSummary = false;
      void renderQA();
    } catch (e: any) {
      note(`${p}-error`, e.message);
    } finally {
      btn.disabled = false;
      syncBtn();
    }
  };

  btn.addEventListener('click', () => {
    const q = input?.value.trim();

    if (ask && q) runAsk(q);
    else runSummary();
  });

  if (input) {
    input.addEventListener('input', syncBtn);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') btn.click(); });
  }

  // A summary cached in an older shape is left to be written again; one written,
  // or an Answer shown, before the read lands keeps the panel.
  if (summaryCacheKey) {
    void cacheGet(summaryCacheKey, summaryTtl).then((cached) => {
      if (!cached?.points || body.style.display === 'block') return;
      renderMediaSummary(cached);
      showingSummary = true;
      syncBtn();
    });
  }

  void renderQA();
  syncBtn();

  return section;
};
