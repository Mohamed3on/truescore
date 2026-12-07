import { MAX_JUDGED, opinionTone, signedNet, mentionsText, reviewMark, trustedStance, type Answer, type Opinions, type ReceiptsRequest, type ReceiptsResponse, type Review, type Stance, type StanceRequest, type StanceResponse, type StanceResult, type Tone } from '@truescore/gmaps-shared';
import { TRUESCORE_API_BASE } from './api-base';
import { cacheGet, cacheSet } from './cache';
import { el, isComputed } from './utils';

// What reviews say about a topic or a question, and which of them make a
// summary's points — read by Jev on the truescore server, which holds its key
// (web/jev.ts); nothing here needs one. A site's content script asks through the
// background worker, which carries the server's password; gmaps.ts runs in the
// page's own world and calls the server directly (the browser adds the password
// there, see background.ts). Every read is optional: null, and the caller shows
// what it showed before.

// A site's content script has the extension's runtime; gmaps.ts, in Maps' own
// world, has neither it nor the need (see above). Anywhere else — a test — reads
// nothing.
const viaWorker = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
const inPage = !viaWorker && typeof location !== 'undefined' && /(^|\.)google\.[a-z.]+$/.test(location.hostname);

// A refusal (no password set, or Jev down) holds off further asks for a while,
// so the star share shows at once instead of after a wait each time.
const OFF_MS = 10 * 60_000;
let offUntil = 0;

// Whether Jev can be asked right now.
const reachable = () => Date.now() >= offUntil && (viaWorker || inPage);

// Each of the server's Jev routes, with the body it takes and the reply it gives.
type JevRoutes = { stance: [StanceRequest, StanceResponse]; receipts: [ReceiptsRequest, ReceiptsResponse] };

const post = async <R extends keyof JevRoutes>(route: R, body: JevRoutes[R][0]): Promise<JevRoutes[R][1] | null> => {
  if (!reachable()) return null;

  try {
    const r = inPage
      ? await fetch(`${TRUESCORE_API_BASE}/api/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .then((res) => (res.ok ? res.json() : null))
      : await chrome.runtime.sendMessage({ type: 'jev', route, body });

    if (!r || r.error) offUntil = Date.now() + OFF_MS;

    // SAFETY: r is the JSON /api/<route> answers, relayed as-is by the worker,
    // and the server builds each route's reply as its wire type.
    return r?.error ? null : (r as JevRoutes[R][1] | null);
  } catch {
    offUntil = Date.now() + OFF_MS;

    return null;
  }
};

// A read is kept, like the summaries: the same question of the same reviews is
// never asked twice.
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const hash = (s: string) => {
  let h = 0x811c9dc5;

  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);

  return (h >>> 0).toString(36);
};

// Each kind of read, as it's kept.
type Kept = { stance: Stance[]; answer: Answer[]; support: number[][] };

const kept = async <K extends keyof Kept>(kind: K, parts: unknown[], read: () => Promise<Kept[K] | null>): Promise<Kept[K] | null> => {
  const key = `ts_jev_${kind}_${hash(JSON.stringify(parts))}`;
  // SAFETY: only this function writes ts_jev_<kind>_ keys, each with a read of that kind.
  const hit = await cacheGet(key, KEEP_MS) as Kept[K] | null;

  if (hit) return hit;
  const fresh = await read();

  if (fresh) cacheSet(key, fresh);

  return fresh;
};

// Each text's stance on `topic`, aligned with the first MAX_JUDGED of `texts`.
export const readStances = (topic: string, texts: string[]): Promise<Stance[] | null> => {
  const read = texts.slice(0, MAX_JUDGED);

  if (!read.length) return Promise.resolve(null);

  return kept('stance', [topic, read], () => post('stance', { topic, texts: read }).then((r) => {
    const stances = r?.stances;

    return stances?.every((s) => !!s) ? stances : null;
  }));
};

// Each text's answer to an Ask's `question`.
export const readAnswers = (question: string, texts: string[]): Promise<Answer[] | null> => {
  const read = texts.slice(0, MAX_JUDGED);

  if (!read.length) return Promise.resolve(null);

  return kept('answer', [question, read], () => post('stance', { question, texts: read }).then((r) => {
    const answers = r?.answers;

    return answers?.every((a) => !!a) ? answers : null;
  }));
};

// A Maps chip's or Search's reviews read for their stance on `topic` (trustedStance).
export const readStanceOf = (topic: string, reviews: Review[]): Promise<StanceResult | null> =>
  trustedStance(topic, reviews, { reachable, stances: readStances });

// Per point, the indices of `texts` that make it.
export const readSupport = (points: string[], texts: string[]): Promise<number[][] | null> =>
  kept('support', [points, texts], () => post('receipts', { points, texts }).then((r) => r?.support ?? null));

// One small sheet for every host skin (daylight, Goodreads paper, Letterboxd and
// Maps at night): colours come from the text around them (currentColor) and the
// score palette (npsColor), so nothing here picks a skin.
const STYLES = `
.ts-opinions { display: inline-flex; align-items: baseline; gap: 6px; }
.ts-op-net { opacity: .55; font-weight: 500; font-size: .8em; }
/* The ▲/▼ filters sit in the small text beside a score, in the island's own
   praise and complaint inks (a skin can set --ts-praise / --ts-complain). */
.ts-op-filters { display: inline-flex; align-items: baseline; gap: 2px; min-width: 11ch; }
.ts-op-filter { font: inherit; font-weight: 600; color: var(--ts-praise, #15803D); padding: 0 3px; margin: 0; background: transparent; border: 1px solid transparent; border-radius: 4px; cursor: pointer; -webkit-tap-highlight-color: transparent; transition: transform 160ms ease-out, background-color 160ms ease-out, border-color 160ms ease-out; }
.ts-op-filter.neg { color: var(--ts-complain, #C2410C); }
.ts-op-filter:active { transform: scale(0.97); }
.ts-op-filter:disabled { opacity: .4; cursor: default; }
.ts-op-filter[aria-pressed="true"] { background: color-mix(in srgb, currentColor 12%, transparent); border-color: color-mix(in srgb, currentColor 45%, transparent); }
@media (hover: hover) and (pointer: fine) { .ts-op-filter:hover:not(:disabled) { border-color: color-mix(in srgb, currentColor 30%, transparent); } }
.ts-op-slot { display: inline-flex; justify-content: flex-end; align-items: baseline; gap: 6px; min-width: 7ch; font-variant-numeric: tabular-nums; }
.ts-op-slot:not(.ts-op-in) { opacity: .4; }
/* A search header's read brings its filters along: its room is held from the start. */
.ars-search-score > .ts-op-slot, .rc-search-score > .ts-op-slot { min-width: 4ch; justify-content: flex-start; }
.ts-op-in > * { animation: ts-op-in 150ms ease-out; }
@keyframes ts-op-in { from { opacity: 0; filter: blur(2px); } to { opacity: 1; filter: none; } }
.ars-complaint-score { margin-left: 6px; font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ars-receipt { margin-left: 6px; padding: 0 7px; font: inherit; font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; color: inherit; opacity: .7; background: transparent; border: 1px solid color-mix(in srgb, currentColor 25%, transparent); border-radius: 999px; cursor: pointer; -webkit-tap-highlight-color: transparent; transition: transform 160ms ease-out, opacity 160ms ease-out, border-color 160ms ease-out; }
.ars-receipt:active { transform: scale(0.97); }
.ars-receipt[aria-expanded="true"] { opacity: 1; border-color: color-mix(in srgb, currentColor 50%, transparent); }
@media (hover: hover) and (pointer: fine) { .ars-receipt:hover { opacity: 1; } }
/* As many reading-width columns as the panel holds: one in a narrow panel, two or more in a wide one. */
.ars-receipt-quotes { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 42ch), 1fr)); align-items: start; gap: 6px; margin: 6px 0 4px; flex-basis: 100%; animation: ts-enter 180ms cubic-bezier(0.23, 1, 0.32, 1); }
.ars-receipt-quotes > .ars-receipt-more { grid-column: 1 / -1; }
/* The sentences that make the point, as a highlighter would mark them (markPassages). */
.ars-receipt-hit { color: inherit; background: color-mix(in srgb, var(--ts-hit, #E8B86D) 30%, transparent); border-radius: 2px; padding: 0 1px; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
.rc-highlight:has(.ars-receipt) { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; }
.rc-highlight:has(.ars-receipt) .rc-h-text { flex: 1; }
.ars-receipt-quote { margin: 0; padding: 6px 8px; font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; border: 1px solid color-mix(in srgb, currentColor 15%, transparent); border-radius: 6px; }
.ars-receipt-more { font-size: 11px; opacity: .65; }
/* A book's or film's divided topic (buildMediaSummary): its name, the share that
   like it and each side's count, a bar of the two, then what each side says. */
.ts-media-split .ars-split-head { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 8px; }
.ts-media-split .ars-split-topic { font-weight: 600; }
.ts-media-split .ars-split-share { font-size: .85em; opacity: .7; font-variant-numeric: tabular-nums; }
.ts-media-split .ars-split-counts { display: inline-flex; gap: 2px; }
.ts-media-split .ars-receipt.ars-split-count { margin: 0; padding: 0 5px; font-size: .85em; opacity: 1; border-color: transparent; border-radius: 4px; }
.ts-media-split .ars-receipt.ars-split-count[aria-expanded="true"] { background: color-mix(in srgb, currentColor 12%, transparent); border-color: color-mix(in srgb, currentColor 45%, transparent); }
@media (hover: hover) and (pointer: fine) { .ts-media-split .ars-receipt.ars-split-count:hover { border-color: color-mix(in srgb, currentColor 30%, transparent); } }
.ts-media-split .ars-split-count:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
.ts-media-split .ars-split-count.pos, .ts-media-split .ars-split-mark.pos { color: var(--ts-praise, #15803D); }
.ts-media-split .ars-split-count.neg, .ts-media-split .ars-split-mark.neg { color: var(--ts-complain, #C2410C); }
.ts-media-split .ars-split-bar { display: flex; gap: 2px; height: 3px; max-width: 16rem; margin: 4px 0 3px; }
.ts-media-split .ars-split-bar > i { flex: 0 0 0; min-width: 3px; border-radius: 2px; opacity: .75; }
.ts-media-split .ars-split-bar > .pos { background: var(--ts-praise, #15803D); }
.ts-media-split .ars-split-bar > .neg { background: var(--ts-complain, #C2410C); }
.ts-media-split .ars-split-side { display: grid; grid-template-columns: 1em 1fr; align-items: baseline; }
.ts-media-split .ars-split-mark { font-size: .6em; }
/* A listed review's stance on the subject, after its stars (stanceMark). */
.ts-stance { font-size: 10px; line-height: 1; color: var(--ts-praise, #15803D); }
.ts-stance.complain { color: var(--ts-complain, #C2410C); }
.ts-stance.mixed { color: var(--ts-mixed, hsl(40, 70%, 35%)); }
.ts-stance.off { color: inherit; opacity: .6; }
.ts-stance.untrusted { font-size: inherit; color: inherit; }
@keyframes ts-enter { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@keyframes ts-fade { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .ars-receipt-quotes, .ts-op-in > * { animation-name: ts-fade; } }
`;

export const ensureJevStyles = () => {
  if (typeof document === 'undefined' || document.getElementById('ts-jev-styles')) return;
  const style = document.createElement('style');
  style.id = 'ts-jev-styles';
  style.textContent = STYLES;
  (document.head ?? document.documentElement).appendChild(style);
};

// How a surface draws the numbers: the classes its own score and count already
// wear (and the colour its score took), so the share and net sit in the same
// fonts, sizes and palette as the star share they replace. No `net` class: the
// surface shows the share alone (an Ask row, whose count is its matches).
export type NumberStyle = { share: (tone: Tone | '') => string; net?: string; color?: (o: Opinions) => string; sparse?: 'count' | 'dash' };

// Opinions as every TrueScore surface shows them: the share of those taking a
// side who are positive, then the net with its sign — or, when too few take a
// side, just how many reviews speak to it (a muted ·N, or — where there's no
// count style). `word` names the positive side where the bare share would be
// ambiguous ("82% yes").
export const opinionNumbers = (o: Opinions, style: NumberStyle, word = ''): HTMLElement[] => {
  if (o.sparse) return [style.net && style.sparse !== 'dash' ? el('span', style.net, `·${o.mentions}`) : el('span', style.share(''), '—')];
  const share = el('span', style.share(opinionTone(o)), `${o.share}%${word && ` ${word}`}`);

  if (style.color) share.style.color = style.color(o);

  return style.net ? [share, el('span', style.net, `·${signedNet(o.net)}`)] : [share];
};

// The same, held together where the host has no row of its own to lay them out
// in (a header, a panel title), with the counts behind them in the tooltip.
export const opinionsEl = (o: Opinions, style: NumberStyle, word = ''): HTMLElement => {
  ensureJevStyles();
  const span = el('span', 'ts-opinions');
  span.title = o.title;
  span.append(...opinionNumbers(o, style, word));

  return span;
};

export const opinionsLabel = (o: Opinions) => (o.sparse ? mentionsText(o.mentions) : `${o.share}% ${o.posWord}, net ${signedNet(o.net)} (${o.title})`);

// A ▲ and a ▼ that list just the reviews praising or complaining about the
// subject; pressing the pressed one again clears it. Instant: a frequent action.
export const opinionFilters = (o: Opinions, current: () => Stance | null, set: (s: Stance | null) => void): HTMLButtonElement[] => {
  const press = (stance: Stance, glyph: string, n: number, word: string) => {
    // SAFETY: el('button') creates a <button>.
    const btn = el('button', `ts-op-filter ${stance === 'praise' ? 'pos' : 'neg'}`, `${glyph}${n}`) as HTMLButtonElement;
    btn.type = 'button';
    btn.disabled = !n;
    btn.dataset.stance = stance;
    btn.setAttribute('aria-label', `${n} ${word} — show only these reviews`);
    btn.setAttribute('aria-pressed', String(current() === stance));
    btn.onclick = () => set(current() === stance ? null : stance);

    return btn;
  };

  return [press('praise', '▲', o.pos, 'praise'), press('complain', '▼', o.neg, 'complain')];
};

export const markPressed = (root: Element, stance: Stance | null) =>
  root.querySelectorAll<HTMLButtonElement>('.ts-op-filter').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.stance === stance)));

// A listed review's mark beside its stars (reviewMark); none when it wasn't read.
export const stanceMark = (stance: Stance | undefined, authorReviews?: number): HTMLElement[] => {
  const m = reviewMark(stance, authorReviews);

  if (!m) return [];
  ensureJevStyles();
  const { text, label } = m;
  const mark = el('span', `ts-stance ${m.cls}`, text);
  mark.title = label;
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', label);

  return [mark];
};

// A summary bullet's receipt: how many reviews make its point; a press opens
// them below it, each as the site's own review card (`renderQuote`, which may
// fetch the reviews to find it among first), or as its text when none holds it.
// `quotes` may be read only then, when their order waits on reviews still
// arriving. `title` says what was checked when it wasn't every review, and
// `label` what the button reads where its count isn't "N reviews" (a divided
// topic's ▲ and ▼). An item's buttons share one box: opening one closes another's.
const isText = (q: string | { text: string }): q is string => typeof q === 'string';

const STOPWORDS = new Set('the and are for with not but this that from have has had was were they them their there its into some very more most than then when what which who will would can could about also just only been being over such those these other each many much your you our all any'.split(' '));

// A text's content words, cut to a rough stem ("stairs" and "stair", "floors"
// and "floor" meet).
const stemsOf = (s: string) => (s.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => !STOPWORDS.has(w)).map((w) => w.replace(/s$/, '').slice(0, 5));

// Marks the sentences of a receipt's review that make `point`: the one sharing
// the most of its words, and any other sharing two or more. The stars, meta and
// host reply are left alone. Words only: a review in another language than the
// point stays unmarked.
const markPassages = (card: HTMLElement, point: string) => {
  const want = new Set(stemsOf(point));

  if (!want.size) return;
  const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  const found: { node: Text; index: number; text: string; score: number }[] = [];

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // SAFETY: a SHOW_TEXT walker yields only Text nodes.
    const text = node as Text;

    if (text.parentElement?.closest('.ars-search-review-head, .ars-search-reply, .rc-review-meta')) continue;

    for (const { segment, index } of sentences.segment(text.data)) {
      found.push({ node: text, index, text: segment.trimEnd(), score: new Set(stemsOf(segment).filter((w) => want.has(w))).size });
    }
  }

  const best = Math.max(0, ...found.map((f) => f.score));

  if (!best) return;

  // Last first, so each earlier sentence's offsets still hold in its node.
  for (const f of found.filter((x) => x.text && (x.score === best || x.score >= 2)).reverse()) {
    const range = document.createRange();
    range.setStart(f.node, f.index);
    range.setEnd(f.node, f.index + f.text.length);
    range.surroundContents(el('mark', 'ars-receipt-hit'));
  }
};

export const receiptButton = <Q extends string | { text: string }>(
  item: HTMLElement,
  n: number,
  quotes: Q[] | (() => Q[]),
  renderQuote: (q: Q) => HTMLElement | null | Promise<HTMLElement | null>,
  title = 'Show the reviews that say this',
  label = `${n} reviews`,
  // What the reviews say, to mark in them: the item's own text, before its button joins it.
  point = item.textContent ?? '',
): HTMLButtonElement => {
  ensureJevStyles();
  // SAFETY: el('button') creates a <button>.
  const btn = el('button', 'ars-receipt', label) as HTMLButtonElement;
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-expanded', 'false');
  btn.addEventListener('click', async () => {
    const wasOpen = btn.getAttribute('aria-expanded') === 'true';
    item.querySelector('.ars-receipt-quotes')?.remove();
    item.querySelectorAll('.ars-receipt').forEach((b) => b.setAttribute('aria-expanded', 'false'));

    if (wasOpen) return;
    btn.setAttribute('aria-expanded', 'true');

    // Open at once, so a second press closes it while the cards are found.
    const box = item.appendChild(el('div', 'ars-receipt-quotes'));
    const shown = isComputed(quotes) ? quotes() : quotes;
    const cards = await Promise.all(shown.map(async (q) => (await renderQuote(q)) ?? el('p', 'ars-receipt-quote', isText(q) ? q : q.text)));
    // Newest first where cards carry their date (quoteCards); the rest keep their order.
    cards.sort((a, b) => (b.dataset.date ?? '').localeCompare(a.dataset.date ?? ''));
    cards.forEach((card) => markPassages(card, point));
    box.append(...cards);

    if (n > shown.length) box.appendChild(el('span', 'ars-receipt-more', `+${n - shown.length} more`));
  });

  return btn;
};

// Space held where counts will land, filled once with a short fade — never a
// number ticking up. `fill` gets the settled element, or the fallback when the
// read came back empty.
export const opinionsSlot = (read: Promise<HTMLElement[] | null>, fallback: () => HTMLElement | null): HTMLElement => {
  ensureJevStyles();
  const slot = el('span', 'ts-op-slot', '…');
  void read.then((filled) => {
    const fell = filled ? null : fallback();
    slot.replaceChildren(...(filled ?? (fell ? [fell] : [])));
    slot.classList.add('ts-op-in');
  });

  return slot;
};
