import { renderMarkdown, renderMarkdownInline } from './markdown';
import { beginPlace, currentPlace, endPlace, type PlaceEpoch } from './place-session';
import { WEEKDAYS, formatHourLabel, isOpenNow, localHourInTz, slotsOf } from './hours';
import { DefaultChatTransport } from 'ai';
import { drawSharedResult } from './shared-result';
import type { SharedLookupEvent } from './shared-lookup';
import {
  fetchJson, fetchWithRetry, ndjsonResponse, postJson, postNdjson, readNdjson, runAsk, streamNdjson,
  type AskMessage, type AskSearch, type AskView, type SearchReviews,
  chipPolarity, compileMatchRegex, displayScore, standoutNames, valueForMoneyScale, overallScoreFromHistogram, parseOrQuery, receiptReviews, isQuoteText, removedCountEstimate, reviewAge, selectScoredChips, sortedDisplayReviews, starString, textReviewsFor, timeAgo,
  answersOf, bySupport, chipSplit, countAnswers, drawSplit, foldSplit, mountBullets, smoothDrafts, streamSummary, mentionsText, MAX_JUDGED, opinionsOf, opinionTone, reviewMark, signedNet, STANCE_MARKS, tooFewMentions, isTrusted, TRUSTED_MIN_REVIEWS, SCORED_CHIP_MIN_REVIEWS, chipRowOrder, pooledReads, replaceChips, type ChipState, type AnswerCounts, type Opinions, type Stance, type StanceCounts, type StanceRequest, type StanceResponse,
  type Chip, type HighlightEvent, type HighlightsResponse, type HistogramResponse,
  type LookupEvent, type LookupPayload, type LookupScore, type PartialScore, type PlaceItem, type PlaceMeta,
  type PlacesResponse, type Quote, type Review, type SearchEvent, type SearchResult,
  type Divided, type SortStats, type Summary, type SummaryDraft, type SummaryHighlight,
  type AskRequest, type HighlightSummaryRequest, type HighlightsRequest, type HistogramRequest, type LookupRequest, type SearchRequest, type SummarizeRequest,
} from '@truescore/gmaps-shared';

// Client-only: the wire Chip plus per-chip UI status while its score streams.
type UiChip = Chip & { state?: ChipState; error?: string; pooled?: boolean };

const $ = (id: string) => document.getElementById(id)!;

// SAFETY: index.html, which loads this bundle, gives each id below the element
// type it's asserted as, and has a <div class="verdict-row">.
const form = $('form') as HTMLFormElement,
  urlInput = $('url') as HTMLInputElement,
  goBtn = $('go') as HTMLButtonElement,
  result = $('result'),
  sharedResult = $('sharedResult'),
  status = $('status'),
  askForm = $('askForm') as HTMLFormElement,
  questionInput = $('question') as HTMLInputElement,
  askBtn = $('askBtn') as HTMLButtonElement,
  answerEl = $('answer'),
  resummarizeBtn = $('resummarize') as HTMLButtonElement,
  highlightsRow = $('highlightsRow'),
  highlightsList = $('highlightsList'),
  highlightsRefreshBtn = $('highlightsRefresh') as HTMLButtonElement,
  alternativesRow = $('alternativesRow'),
  alternativesList = $('alternativesList'),
  searchForm = $('searchForm') as HTMLFormElement,
  searchInput = $('searchInput') as HTMLInputElement,
  searchBtn = $('searchBtn') as HTMLButtonElement,
  searchRefreshBtn = $('searchRefreshBtn') as HTMLButtonElement,
  chipPanel = $('chipPanel'),
  chipPanelTitle = $('chipPanelTitle'),
  chipPanelFigure = $('chipPanelFigure'),
  chipBody = $('chipBody'),
  chipSummarizeBtn = $('chipSummarize') as HTMLButtonElement,
  chipCloseBtn = $('chipClose') as HTMLButtonElement,
  chipAskForm = $('chipAskForm') as HTMLFormElement,
  chipQuestionInput = $('chipQuestion') as HTMLInputElement,
  chipAskBtn = $('chipAskBtn') as HTMLButtonElement,
  highlightsListEl = $('highlights'),
  placesSection = $('places'),
  placesList = $('placesList'),
  placesToggle = $('placesToggle') as HTMLButtonElement,
  explainerEl = $('explainer');

const PLACES_TOP_N = 8;
let placesCache: PlaceItem[] = [];
let placesExpanded = false;

let currentMergedPct = 0;
let currentDisplayPct = 0;

// The chip panel shows one subject at a time — a highlight chip or a free-text
// search result — so model it as one discriminated union rather than two
// mutually-exclusive nullable globals with a "set one, null the other" invariant.
type ActivePanel = { kind: 'highlight'; chip: UiChip } | { kind: 'search'; result: SearchResult };

let activePanel: ActivePanel | null = null;

const panelReviews = (): Review[] | undefined =>
  activePanel?.kind === 'highlight' ? activePanel.chip.reviews : activePanel?.kind === 'search' ? activePanel.result.reviews : undefined;

const panelFilter = (): string | undefined =>
  activePanel?.kind === 'highlight' ? activePanel.chip.label : activePanel?.kind === 'search' ? activePanel.result.query : undefined;

let currentHighlights: UiChip[] = [];

// Standouts (praised items) and Better-alternatives (rival places) are the same
// kind of group: each item is auto-scored by its own label search (a SearchResult
// once scored); clicking one opens it in the search panel. Standouts join the
// topic chips' row (renderTopics); alternatives keep a row of their own.
// `names`: what its search looks for (standoutNames).
type ScoredChip = { item: string; names: string[]; state: ChipState; result?: SearchResult };

type ScoredGroups = {
  standouts: { chips: ScoredChip[] };
  alternatives: { chips: ScoredChip[]; row: HTMLElement; list: HTMLElement; chipClass: string };
};

const scoredGroups: ScoredGroups = {
  standouts: { chips: [] },
  alternatives: { chips: [], row: alternativesRow, list: alternativesList, chipClass: 'alternative-chip' },
};

type ScoredKind = keyof typeof scoredGroups;

// Per better alternative, how many reviews say they'd rather go there (the
// summary's receipts); unset for a summary Jev didn't check.
let preferredBy: Record<string, number> | undefined;

function setStatus(msg: string, isErr = false) {
  status.textContent = msg;
  status.classList.toggle('err', isErr);
}

// Session-health banner: the server can only fetch reviews while it holds a live
// Google Maps session. When it's stale/credless every lookup reads empty, so say so
// instead of showing silent zeros.
const sessionBanner = $('sessionBanner');

async function refreshSessionHealth() {
  try {
    const r = await fetch('/api/session-health', { cache: 'no-store' });

    // Not signed in (or the password changed): sign in, then come back here.
    if (r.status === 401) location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;

    if (!r.ok) return;
    // SAFETY: server.ts answers a 2xx /api/session-health with json({ healthy }).
    const { healthy } = (await r.json()) as { healthy: boolean };
    sessionBanner.hidden = healthy;
  } catch { /* transient network issue — leave the banner as-is */ }
}

function scoreClass(pct: number) {
  if (pct >= 60) return 'pos';

  if (pct <= 30) return 'neg';

  return 'mid';
}

// Build one element: tag + optional class + optional text. Collapses the
// pervasive createElement / className / textContent triples into one call.
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);

  if (cls) e.className = cls;

  if (text != null) e.textContent = text;

  return e;
}

// A chip's or a Search's opinions, once Jev has read what its reviews say;
// null keeps the star share it had before.
const opinionsFor = (s: { stance?: StanceCounts; of?: number }): Opinions | null => (s.stance ? opinionsOf(s.stance, s.of) : null);

// Opinions in the surface's own number styles, where the star share sat: the
// share of those taking a side who are positive in its % class, coloured by tone
// ("77%", or "82% yes" for an Ask), then the net in its count class ("·+37") — or,
// too few taking a side, just how many reviews speak to it (·N, or — with no count
// class). The counts behind them go in the tooltip and the accessible name.
function opinionNumbers(o: Opinions, pctCls: string, countCls?: string, word = ''): HTMLElement[] {
  if (o.sparse) return [countCls ? el('span', countCls, `·${o.mentions}`) : el('span', pctCls, '—')];
  const share = el('span', `${pctCls} ${opinionTone(o)}`, `${o.share}%${word && ` ${word}`}`);

  return countCls ? [share, el('span', countCls, `·${signedNet(o.net)}`)] : [share];
}

const opinionsLabel = (label: string, o: Opinions) =>
  `${label}: ${o.sparse ? mentionsText(o.mentions) : `${o.share}% ${o.posWord}, net ${signedNet(o.net)} (${o.title})`}`;

// A topic's opinions as counts, never a share: ▲praise ▼complain with the zeros
// left out, or ●N when every review that speaks to it is mixed. Two praises
// read as two, not as a 100% that outshines thirty-eight.
function opinionCounts(o: Opinions): HTMLElement[] {
  const counts = [o.pos && el('span', 'pct pos', `▲${o.pos}`), o.neg && el('span', 'pct neg', `▼${o.neg}`)].filter((c): c is HTMLSpanElement => !!c);

  return counts.length ? counts : [el('span', 'pct mid', `●${o.mentions}`)];
}

// The one chip-button shape shared by highlights, scored groups, and pending
// placeholders: label · <pct span> · optional ·count, or label · opinion counts
// once Jev has read the reviews. `pct` is the middle span's {text, class};
// `cls` adds button modifiers (loading / errored / alternative-chip).
type ChipSpec = { label: string; pct: { text: string; cls: string }; count?: number | null; opinions?: Opinions | null; cls?: string; token?: string; title?: string; disabled?: boolean; onClick?: () => void };

function chip(spec: ChipSpec): HTMLButtonElement {
  const btn = el('button', spec.cls ? `chip ${spec.cls}` : 'chip');
  btn.type = 'button';

  if (spec.token) btn.dataset.token = spec.token;

  if (spec.title) btn.title = spec.title;
  btn.append(el('span', 'label', spec.label));

  if (spec.opinions) {
    btn.append(...opinionCounts(spec.opinions));
    btn.title = spec.opinions.title;
    btn.setAttribute('aria-label', `${spec.label}: ${spec.opinions.title}`);
  } else {
    btn.append(el('span', `pct ${spec.pct.cls}`, spec.pct.text));

    if (spec.count != null) btn.append(el('span', 'count', `·${spec.count}`));
  }

  if (spec.onClick) btn.addEventListener('click', spec.onClick);

  if (spec.disabled) btn.disabled = true;

  return btn;
}

// A topic fewer than two reviews actually speak to is dropped, as a scored chip is.
const spokenOf = (c: { stance?: StanceCounts }) => !c.stance || !tooFewMentions(opinionsOf(c.stance));

// Topic chips and standouts share one row, ranked together: Jev reads both the
// same way, so one order fits both. A standout naming a topic pools into it (see
// pooledView). While anything is still loading the row keeps its order, newcomers
// joining at the end, so nothing moves under a thumb; once everything is in it
// sorts once (chipRowOrder).
type TopicEntry = { key: string; state: ChipState; stance?: StanceCounts; score?: { scorePct: number }; count: number; chip: () => HTMLButtonElement };

let topicOrder: string[] = [];

// What the row says while it has no topic chips ("finding topics…").
let topicsNote: string | null = null;

// A place whose topic chips and summary are cached still searches its standouts
// and fetches its pooled topics' reviews, each a quick answer from the server's
// cache. Its row waits for them — never past this — and paints once, already in
// its final order, instead of rising in and re-sorting.
const TOPICS_HOLD_MS = 1500;
let topicsHeldUntil = 0;
let topicsHold: ReturnType<typeof setTimeout> | undefined;

function topicChip(h: UiChip, state: ChipState): HTMLButtonElement {
  const pct = state === 'done' && h.score
    ? { text: `${h.score.scorePct}%`, cls: chipPolarity(h.score.scorePct, currentMergedPct) }
    : state === 'error' ? { text: '✗', cls: 'neg' } : { text: '…', cls: 'chip-pending' };

  const b = chip({
    label: h.label, pct, count: h.count, token: h.token, opinions: state === 'done' ? opinionsFor(h) : null,
    cls: state === 'loading' ? 'loading' : state === 'error' ? 'errored' : undefined,
    title: state === 'error' && h.error ? h.error : undefined,
    disabled: state !== 'done',
    onClick: state === 'done' ? () => onHighlightClick(h) : undefined,
  });

  // Built open: added once it's on screen, .chip's transition would fade the
  // open look in again on every render.
  b.classList.toggle('active', activePanel?.kind === 'highlight' && activePanel.chip.token === h.token);

  return b;
}

const standoutChip = (item: string, r: SearchResult) => chip({
  label: item, count: r.totalReviews, opinions: opinionsFor(r), onClick: () => showSearchPanel(r),
  pct: { text: r.trustedReviews ? `${r.scorePct}%` : '—', cls: chipPolarity(r.scorePct, currentMergedPct) },
});

// A topic and a standout naming the same thing, pooled into one chip
// (pooledReads). A looked-up place ships its chips without reviews, so a topic's
// are fetched first and the chip is null until they land; a topic whose reviews
// never come stays as it was.
const poolFetches = new WeakMap<UiChip, 'waiting' | 'done'>();
const pooledViews = new WeakMap<UiChip, { r: SearchResult; view: UiChip }>();

function pooledView(h: UiChip, r: SearchResult): UiChip | null {
  if (!h.reviews) {
    const fetched = poolFetches.get(h);

    if (fetched === 'done') return h;

    if (!fetched) {
      poolFetches.set(h, 'waiting');
      void ensureHighlightReviews(h).finally(() => { poolFetches.set(h, 'done'); renderTopics(); });
    }

    return null;
  }

  const kept = pooledViews.get(h);

  if (kept?.r === r) return kept.view;
  const view: UiChip = { ...h, ...pooledReads(h, r), pooled: true };
  pooledViews.set(h, { r, view });

  return view;
}

function renderTopics() {
  // A standout goes by each of its names; a topic called by one pools into it.
  const byName = new Map(scoredGroups.standouts.chips.flatMap((d) => d.names.map((n) => [n.toLowerCase(), d] as const)));
  const standouts = new Set(scoredGroups.standouts.chips);
  const entries: TopicEntry[] = [];
  let settled = true;

  for (const h of currentHighlights) {
    const key = h.label.toLowerCase();
    const s = byName.get(key);

    // Another topic going by its names holds it already, and its search took
    // this topic's reviews in too.
    if (s && !standouts.has(s)) continue;
    const state: ChipState = h.state ?? (h.score ? 'done' : 'loading');
    const view = state === 'done' && s?.result ? pooledView(h, s.result) : h;

    if (state === 'loading' || s?.state === 'loading' || !view) settled = false;
    const c = view ?? h;

    // Dropped, a topic leaves its standout, if any, to show on its own.
    if (state === 'done' && !spokenOf(c)) continue;

    if (s) standouts.delete(s);
    entries.push({ key, state, stance: c.stance, score: c.score, count: c.count, chip: () => topicChip(c, state) });
  }

  for (const d of standouts) {
    const key = d.item.toLowerCase();
    const r = d.result;

    if (d.state === 'loading') {
      settled = false;
      entries.push({ key, state: 'loading', count: 0, chip: () => chip({ label: d.item, pct: { text: '…', cls: 'chip-pending' }, cls: 'loading', disabled: true }) });
    } else if (r && (r.stance ? !tooFewMentions(opinionsOf(r.stance)) : r.totalReviews >= SCORED_CHIP_MIN_REVIEWS)) {
      entries.push({ key, state: 'done', stance: r.stance, score: r, count: r.totalReviews, chip: () => standoutChip(d.item, r) });
    }
  }

  if (!settled && Date.now() < topicsHeldUntil) {
    clearTimeout(topicsHold);
    topicsHold = setTimeout(renderTopics, topicsHeldUntil - Date.now());

    return;
  }

  topicsHeldUntil = 0;
  const order = chipRowOrder(entries, topicOrder, settled, currentMergedPct);
  topicOrder = order.map((e) => e.key);
  replaceChips(highlightsList, order.map((e) => ({ key: e.key, el: e.chip() })), topicsNote ? [el('span', 'chip-loading', topicsNote)] : []);
  highlightsRow.hidden = !order.length && !topicsNote;
  setActiveChip(activePanel?.kind === 'highlight' ? activePanel.chip.token : undefined);
}

function renderHighlights(highlights: UiChip[]) {
  currentHighlights = highlights;
  topicsNote = null;
  renderTopics();
}

// Render the alternatives' chips, progressive-enhancement style: items still
// being scored show immediately as pulsing "…" placeholders, scored ones (≥2
// mentions, most-mentioned first) show their score and open the search panel on
// click. Scores fill in inline; a chip that lands below 2 mentions drops out.
// Standouts render in the topics row instead.
function renderScored(kind: ScoredKind) {
  if (kind === 'standouts') {
    // A split row naming a standout takes its counts once it's scored.
    if (mainSummary) void mainBullets.settle(bulletsOf(mainSummary, true, true));

    return renderTopics();
  }

  const g = scoredGroups[kind];
  const scored = selectScoredChips(g.chips, (d) => d.result && (d.result.stance ? { totalReviews: opinionsOf(d.result.stance).mentions } : d.result));
  const pending = g.chips.filter((d) => d.state === 'loading');
  g.row.hidden = scored.length === 0 && pending.length === 0;
  g.list.replaceChildren(
    ...scored.map((d) => {
      const r = d.result!;
      // A better alternative reads as how many say they'd rather go there, once
      // the summary's receipts are in.
      const prefer = preferredBy?.[d.item];

      return chip({
        label: d.item, cls: g.chipClass || undefined, count: r.totalReviews,
        pct: prefer != null ? { text: `${prefer} prefer it`, cls: 'prefer' } : { text: r.trustedReviews ? `${r.scorePct}%` : '—', cls: chipPolarity(r.scorePct, currentMergedPct) },
        opinions: prefer != null ? null : opinionsFor(r),
        onClick: () => showSearchPanel(r),
      });
    }),
    ...pending.map((d) => chip({
      label: d.item, pct: { text: '…', cls: 'chip-pending' },
      cls: g.chipClass ? `${g.chipClass} loading` : 'loading', disabled: true,
    })),
  );
}

async function scoreChip(kind: ScoredKind, featureId: string, d: ScoredChip) {
  const epoch = currentPlace();
  const names = d.names;
  // A search started since by more names (applyAliases) is the one that counts.
  const current = () => epoch?.featureId === featureId && epoch.alive && d.names === names;

  try {
    // The server expands each name to its accent/hyphen/space spellings.
    let result: SearchResult | null = null;

    for await (const evt of streamNdjson<SearchEvent>('/api/search', { featureId, query: names.join(' OR ') } satisfies SearchRequest)) {
      if (evt.type === 'search') result = evt.result;
    }

    if (!current()) return;

    // A search by more names that finds nothing (a throttle) keeps what an earlier one found.
    if (result?.totalReviews || !d.result) d.result = result ?? undefined;
    d.state = d.result ? 'done' : 'error';
  } catch {
    if (!current()) return;

    if (!d.result) d.state = 'error';
  }

  renderScored(kind);
}

// Aliases that land after the summary: its standouts pool by all their names at
// once, and the ones they name search again by them.
function applyAliases(aliases: Record<string, string[]>, featureId: string) {
  for (const d of scoredGroups.standouts.chips) {
    const names = standoutNames(d.item, aliases);

    if (names.length === d.names.length) continue;
    d.names = names;
    void scoreChip('standouts', featureId, d);
  }

  renderTopics();
}

function showScored(kind: ScoredKind, items: string[] | undefined, featureId: string, aliases?: Record<string, string[]>) {
  const g = scoredGroups[kind];
  g.chips = (items ?? []).map((item): ScoredChip => ({ item, names: standoutNames(item, aliases), state: 'loading' }));
  renderScored(kind);

  for (const d of g.chips) scoreChip(kind, featureId, d);
}

function clearScored(kind: ScoredKind) {
  scoredGroups[kind].chips = [];
  renderScored(kind);
}

function showHighlightsLoading(msg: string) {
  currentHighlights = [];
  topicsNote = msg;
  renderTopics();
}

// The open topic's chip; a standout (no token) never shows as open.
function setActiveChip(token?: string) {
  highlightsList.querySelectorAll<HTMLButtonElement>('.chip[data-token]').forEach((c) => {
    c.classList.toggle('active', c.dataset.token === token);
    c.setAttribute('aria-pressed', String(c.dataset.token === token));
  });
}

// The panel's subject on top, then its figure: what its reviews say as counts —
// each a filter on the list below, pressed again or Esc to clear — or, unread,
// its star share; then the trusted reviews they come from (the rest are folded
// at the end of the list, see renderReviewList).
type PanelStats = { scorePct: number; trustedReviews: number; stance?: StanceCounts; of?: number };

function setPanelTitle(label: string, s: PanelStats) {
  chipPanelTitle.textContent = label;
  chipPanelFigure.title = s.stance ? opinionsOf(s.stance, s.of).title : '';
  chipPanelFigure.replaceChildren(
    ...(s.stance ? opinionFilters(s.stance) : [el('span', `pct ${chipPolarity(s.scorePct, currentMergedPct)}`, `${s.scorePct}%`)]),
    el('span', 'op-base', `of ${s.trustedReviews} trusted`),
  );
}

// The review list's filter, by what reviews say: set by a count in the panel
// title, cleared when the panel shows another subject.
let stanceFilter: Stance | null = null;

const panelStances = (): Record<string, Stance> | undefined =>
  activePanel?.kind === 'highlight' ? activePanel.chip.stances : activePanel?.kind === 'search' ? activePanel.result.stances : undefined;

// Every stance a filter, in the marks the cards wear: ▲ and ▼ always, a zero
// greyed out with nothing behind it; ● and ○ only when some review takes them.
const FILTERS: { stance: Stance; cls: string; word: string }[] = [
  { stance: 'praise', cls: 'pos', word: 'praise it' },
  { stance: 'complain', cls: 'neg', word: 'complain about it' },
  { stance: 'mixed', cls: 'mid', word: 'mixed or neutral' },
  { stance: 'off', cls: 'off', word: 'not about it' },
];

function opinionFilters(c: StanceCounts): HTMLButtonElement[] {
  return FILTERS.flatMap(({ stance, cls, word }) => {
    const n = c[stance];

    if (!n && cls !== 'pos' && cls !== 'neg') return [];
    const btn = el('button', `op-filter ${cls}`, `${STANCE_MARKS[stance].text}${n}`);
    btn.type = 'button';
    btn.dataset.stance = stance;
    btn.disabled = !n;
    btn.classList.toggle('zero', !n);
    btn.setAttribute('aria-label', `${n} ${word}: show only these reviews`);
    btn.setAttribute('aria-pressed', String(stanceFilter === stance));
    btn.addEventListener('click', () => setStanceFilter(stanceFilter === stance ? null : stance));

    return btn;
  });
}

// Instant, with no animation: it's a frequent action. The list only scrolls into
// view when it's off screen.
function setStanceFilter(stance: Stance | null) {
  stanceFilter = stance;
  chipPanelFigure.querySelectorAll<HTMLButtonElement>('.op-filter').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.stance === stance)));
  renderReviewList(panelReviews() ?? []);
  const top = chipBody.getBoundingClientRect().top;

  if (top < 0 || top > window.innerHeight) chipBody.scrollIntoView({ block: 'nearest' });
}

// Esc clears a filter first, then closes the panel (but not from a half-typed question).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || chipPanel.hidden) return;

  if (stanceFilter) setStanceFilter(null);
  else if (!(e.target instanceof HTMLInputElement)) closeChipPanel();
});

const scrollBehavior = (): ScrollBehavior => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

function showChipPanel(h: UiChip) {
  activePanel = { kind: 'highlight', chip: h };
  stanceFilter = null;
  untrustedOpen = false;
  setActiveChip(h.token);
  setPanelTitle(h.label.toUpperCase(), { scorePct: h.score?.scorePct ?? 0, trustedReviews: h.score?.trustedReviews ?? 0, stance: h.stance, of: h.of });
  renderReviewList(h.reviews ?? []);
  chipPanel.hidden = false;
  highlightsListEl.style.display = 'none';
  chipSummarizeBtn.disabled = false;
  chipSummarizeBtn.textContent = 'SUMMARIZE';
  chipQuestionInput.value = '';
  chipPanelTitle.focus({ preventScroll: true });
  chipPanel.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
}

function closeChipPanel() {
  activePanel = null;
  stanceFilter = null;
  setActiveChip(undefined);
  chipPanel.hidden = true;
  highlightsListEl.style.display = '';
  searchInput.value = '';
  chipQuestionInput.value = '';
  setStatus('');
}

async function askChipPanel() {
  const q = chipQuestionInput.value.trim();
  const epoch = currentPlace();

  if (!q || !epoch) return;
  const reviews = panelReviews();
  const filter = panelFilter();

  if (!reviews || !filter) return;
  const reviewTexts = textReviewsFor(reviews);

  if (!reviewTexts.length) {
    setStatus('No review text available', true);

    return;
  }

  chipAskBtn.disabled = true;
  setStatus('');
  const answer = el('div', 'answer');
  chipBody.replaceChildren(answer);

  try {
    await streamAsk(answer, q, { featureId: epoch.featureId, filter, reviewTexts }, epoch);

    if (epoch.alive) chipQuestionInput.value = '';
  } catch (e) {
    if (epoch.alive) setStatus(e instanceof Error ? e.message : String(e), true);
  } finally {
    chipAskBtn.disabled = false;
  }
}

// Paint an Ask into `box` (an .answer element) as it runs: a row per Search the
// model had us run — count climbing, then kept, and clicking opens its reviews —
// a reading pulse while the model works, the Answer's markdown as it's written,
// and for a replayed Answer when it was written + Ask again. Searches go through
// /api/search, the cached Search the search box runs.
async function streamAsk(box: HTMLElement, question: string, body: Omit<AskRequest, 'messages'>, epoch: PlaceEpoch) {
  const rows = el('div', 'ask-searches');
  const text = el('div', 'ask-text reading');
  const note = el('div', 'ask-note');
  box.replaceChildren(rows, text, note);
  const ctrl = new AbortController();

  const search: SearchReviews = async (query, onFound) => {
    for await (const e of streamNdjson<SearchEvent>('/api/search', { featureId: epoch.featureId, query, asWritten: true } satisfies SearchRequest, ctrl.signal)) {
      if (e.type === 'search-progress') onFound(e.totalReviews);
      else if (e.type === 'search') {
        const texts = textReviewsFor(e.result.reviews);
        readAnswers(question, query, texts);

        return { texts, scorePct: e.result.scorePct, trustedReviews: e.result.trustedReviews };
      }
    }

    return null;
  };

  let shown: AskView | undefined;
  await runAsk(new DefaultChatTransport<AskMessage>({ api: '/api/ask', body }), question, search, (v) => {
    if (!epoch.alive) return ctrl.abort();

    if (v.searches !== shown?.searches) rows.replaceChildren(...v.searches.map((s) => askSearchRow(s, question)));

    if (v.text !== shown?.text) renderMarkdown(text, v.text);
    text.classList.toggle('reading', !v.done && !v.text && v.searches.every((s) => s.done));

    if (v.answeredAt && !shown?.answeredAt) {
      const again = el('button', 'ghost-btn', 'ASK AGAIN');
      again.type = 'button';
      again.addEventListener('click', () => {
        streamAsk(box, question, { ...body, force: true }, epoch).catch((e) => {
          if (epoch.alive) setStatus(e instanceof Error ? e.message : String(e), true);
        });
      });
      note.replaceChildren(el('span', 'micro', `ANSWERED ${timeAgo(v.answeredAt).toUpperCase()}`), again);
    }

    shown = v;
  }, ctrl.signal);
}

// What each Ask Search's matches say to the question, read by Jev once the
// matches are in (see streamAsk): settled, pending, or null when it couldn't —
// the row then keeps the matches' TrueScore.
const askAnswers = new Map<string, AnswerCounts | Promise<AnswerCounts | null> | null>();
const answersKey = (question: string, query: string) => `${question}\u0000${query}`;

function askSearchRow(s: AskSearch, question: string): HTMLButtonElement {
  const row = el('button', s.done ? 'ask-search' : 'ask-search live');
  row.type = 'button';
  row.disabled = !s.done || !s.found;
  row.title = s.found == null ? "Couldn't search right now" : `${s.query} — open these reviews`;
  row.append(
    el('span', 'micro', s.done ? 'SEARCHED ALL REVIEWS' : 'SEARCHING ALL REVIEWS'),
    el('span', 'ask-search-terms', parseOrQuery(s.query).join(' · ')),
  );
  const read = s.answers ?? askAnswers.get(answersKey(question, s.query));

  const counts = (a: AnswerCounts) => {
    const o = answersOf(a);
    row.setAttribute('aria-label', `${parseOrQuery(s.query).join(', ')}: ${opinionsLabel('answers', o)}`);
    row.title = `${row.title} — ${o.title}`;

    // The share alone, in the row's own % style: its count is the matches'.
    return opinionNumbers(o, 'ask-search-pct', undefined, 'yes');
  };

  if (read instanceof Promise) {
    // Space held at the counts' width, filled once — a crossfade, never a tick-up.
    const slot = el('span', 'op-slot', '…');
    row.append(slot);
    void read.then((a) => {
      if (!slot.isConnected) return;
      slot.replaceChildren(...(a ? counts(a) : [starShare(s)]));
      slot.classList.add('op-in');
    });
  } else if (read) row.append(...counts(read));
  // The matches' TrueScore, graded against the place's like the topic chips.
  else if (s.scorePct != null) row.append(starShare(s));
  row.append(el('span', 'ask-search-count', s.found == null ? '—' : `·${s.found}`));
  row.addEventListener('click', () => {
    searchInput.value = s.query;
    runSearch(s.query);
  });

  return row;
}

const starShare = (s: AskSearch) => el('span', `ask-search-pct ${chipPolarity(s.scorePct ?? 0, currentMergedPct)}`, s.trustedReviews ? `${s.scorePct}%` : '—');

// Jev's read of how an Ask Search's matches answer the question, asked once per
// question and Search; null when it can't (the row keeps its TrueScore).
function readAnswers(question: string, query: string, texts: string[]): void {
  const key = answersKey(question, query);

  if (askAnswers.has(key) || !texts.length) return;

  const read = postJson<StanceResponse>('/api/stance', { question, texts: texts.slice(0, MAX_JUDGED) } satisfies StanceRequest)
    .then((r) => (r.answers ? countAnswers(r.answers) : null), () => null)
    .then((a) => {
      askAnswers.set(key, a);

      return a;
    });

  askAnswers.set(key, read);
}

function showSearchPanel(r: SearchResult) {
  activePanel = { kind: 'search', result: r };
  stanceFilter = null;
  untrustedOpen = false;
  setActiveChip(undefined);
  setPanelTitle(`"${r.query.toUpperCase()}"`, r);
  chipPanel.hidden = false;
  highlightsListEl.style.display = 'none';
  chipSummarizeBtn.disabled = false;
  chipQuestionInput.value = '';

  if (r.summary) {
    chipSummarizeBtn.textContent = 'SHOW REVIEWS';
    renderChipSummary(r.summary);
  } else {
    chipSummarizeBtn.textContent = 'SUMMARIZE';
    renderReviewList(r.reviews);
  }

  chipPanelTitle.focus({ preventScroll: true });
  chipPanel.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
}

// Fill `target` with `text`, wrapping case-insensitive occurrences of `terms`
// in <mark class="review-mark">. Review text is plain (no markdown), so build
// the nodes directly rather than walking a rendered tree.
function highlightInto(target: HTMLElement, text: string, terms: string[]) {
  const re = compileMatchRegex(terms);

  if (!re) {
    target.textContent = text;

    return;
  }

  let last = 0;

  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) target.appendChild(document.createTextNode(text.slice(last, m.index)));
    const mark = document.createElement('mark');
    mark.className = 'review-mark';
    mark.textContent = m[0];
    target.appendChild(mark);
    last = m.index + m[0].length;
  }

  if (last < text.length) target.appendChild(document.createTextNode(text.slice(last)));
}

// A listed review's mark after its stars (reviewMark); none when it wasn't read.
function stanceMark(stance: Stance | undefined, authorReviews: number, subject: string): HTMLElement[] {
  const m = reviewMark(stance, authorReviews, subject);

  if (!m) return [];
  const { text, label } = m;
  const mark = el('span', `review-stance ${m.cls}`, text);
  mark.title = label;
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', label);

  return [mark];
}

// Whether the panel's untrusted reviews are unfolded; each new subject starts folded.
let untrustedOpen = false;

function reviewCard(r: Review, stance: Stance | undefined, subject: string, terms: string[]): HTMLLIElement {
  const stars = el('span', 'review-stars', starString(r.stars));
  stars.setAttribute('role', 'img');
  stars.setAttribute('aria-label', `${r.stars} star${r.stars === 1 ? '' : 's'}`);
  const meta = el('div', 'review-meta');
  meta.append(stars, ...stanceMark(stance, r.reviewerReviewCount, subject), el('span', 'review-age', reviewAge(r.timestamp)));
  const text = el('p', 'review-text');
  highlightInto(text, r.text, r.matchTerms?.length ? r.matchTerms : terms);
  const card = el('li', isTrusted(r.reviewerReviewCount) ? 'review-card' : 'review-card untrusted');
  card.append(meta, text);

  return card;
}

// The reviews the score counts come first. The untrusted ones, which it skips and
// Jev never reads, fold into one row after them that says why.
function renderReviewList(reviews: Review[]) {
  // Same precedence as askChipPanel's `filter`: a chip search by its label, a
  // text search by its query — tokenized to words. Only the fallback for reviews
  // with no exact offsets (e.g. a shown translation); else r.matchTerms wins.
  const fallback = (activePanel?.kind === 'highlight' ? [activePanel.chip.label] : activePanel?.kind === 'search' ? parseOrQuery(activePanel.result.query) : [])
    .flatMap((t) => t.split(/\s+/));

  const stances = panelStances();
  const subject = panelFilter()?.toLowerCase() ?? 'it';
  const shown = sortedDisplayReviews(stanceFilter && stances ? reviews.filter((r) => stances[r.reviewId] === stanceFilter) : reviews);

  const list = (rs: Review[]) => {
    const ul = el('ul', 'review-list');
    ul.append(...rs.map((r) => reviewCard(r, stances?.[r.reviewId], subject, fallback)));

    return ul;
  };

  const trusted = shown.filter((r) => isTrusted(r.reviewerReviewCount));
  const untrusted = shown.filter((r) => !isTrusted(r.reviewerReviewCount));
  const n = untrusted.length;
  const why = `Their authors have fewer than ${TRUSTED_MIN_REVIEWS} reviews, so the score skips them.`;

  if (!shown.length) chipBody.replaceChildren(el('div', 'chip-loading', 'No reviews with text to show'));
  else if (!trusted.length) chipBody.replaceChildren(el('p', 'untrusted-why', `All ${n} untrusted. ${why}`), list(untrusted));
  else if (!n) chipBody.replaceChildren(list(trusted));
  else {
    const fold = el('button', 'untrusted-fold');
    fold.type = 'button';
    fold.setAttribute('aria-expanded', String(untrustedOpen));
    fold.append(el('span', 'untrusted-count', `${untrustedOpen ? 'Hide' : 'Show'} ${n} untrusted review${n === 1 ? '' : 's'}`), el('span', 'untrusted-why', why));
    fold.addEventListener('click', () => {
      untrustedOpen = !untrustedOpen;
      renderReviewList(reviews);
      chipBody.querySelector<HTMLButtonElement>('.untrusted-fold')?.focus({ preventScroll: true });
    });
    chipBody.replaceChildren(list(trusted), fold, ...(untrustedOpen ? [list(untrusted)] : []));
  }
}

// A summary's bullets in `ul`, drawn in place as it streams in (gmaps-shared
// summary-draw): one <li> per highlight — a mark for which way it leans, its
// text, and its receipt once Jev checked it: how many reviews make the point, a
// button that opens them under the bullet. The topics reviewers split on are
// rows of the same list (bulletsOf), each folded to its counts (foldSplit).
const bulletsIn = (ul: HTMLElement) => {
  ul.replaceChildren();

  return mountBullets<SummaryHighlight | Divided>(ul, (h) => ('topic' in h ? h.topic : h.text), () => el('li'), (li, h) => {
    if ('topic' in h) {
      li.className = li.classList.contains('open') ? 'ars-split open' : 'ars-split';
      drawSplit(li, { ...h, pos: h.pos?.support, neg: h.neg?.support }, renderMarkdownInline, (side, n, label, say) =>
        receipt(li, n, h[side]!.quotes, label, `Show the ${n} that ${say}`));

      return foldSplit(li);
    }

    li.className = '';
    const tone = h.sentiment === 'positive' ? 'pos' : h.sentiment === 'negative' ? 'neg' : 'neutral';
    const mark = el('span', `h-mark ${tone}`, tone === 'pos' ? '▲' : tone === 'neg' ? '▼' : '●');
    mark.setAttribute('aria-hidden', 'true');
    const text = el('span', 'h-text');
    renderMarkdownInline(text, h.text ?? '');
    li.replaceChildren(mark, text);

    if (h.support != null) li.appendChild(receipt(li, h.support, h.quotes ?? []));
  });
};

// The rows of a summary: the split topics first, as the model writes them
// first, then the bullets — checked, most-backed first, whichever way they lean.
// `main`: the place's own summary, whose standouts are on screen beside it, so a
// topic naming one counts as that chip does (chipSplit; null while it's scored).
const bulletsOf = ({ highlights, divided = [] }: SummaryDraft, checked: boolean, main = false) => {
  if (!checked) return [...divided, ...highlights];

  const chipRead = (item: string | undefined) => {
    const d = scoredGroups.standouts.chips.find((c) => c.item === item);

    return d?.state === 'error' ? undefined : d?.result ?? null;
  };

  return [...divided.flatMap((t) => chipSplit(t, main ? chipRead(t.item) : undefined) ?? []), ...bySupport(highlights)];
};

// A row's buttons share one box: opening one closes another's.
function receipt(li: HTMLElement, support: number, quotes: Quote[], label = `${support} reviews`, title = 'Show the reviews that say this'): HTMLButtonElement {
  const btn = el('button', 'receipt', label);
  btn.type = 'button';
  btn.setAttribute('aria-expanded', 'false');
  btn.title = title;
  btn.addEventListener('click', () => {
    const wasOpen = btn.getAttribute('aria-expanded') === 'true';
    li.querySelector('.receipt-quotes')?.remove();
    li.querySelectorAll('.receipt').forEach((b) => b.setAttribute('aria-expanded', 'false'));

    if (wasOpen) return;
    btn.setAttribute('aria-expanded', 'true');

    // Each as the panel lists it; a text none of the reviews here holds stays text.
    const box = el('ul', 'receipt-quotes review-list');

    for (const q of receiptReviews(quotes, panelReviews())) {
      box.appendChild(isQuoteText(q) ? el('li', 'receipt-quote', q) : reviewCard(q, undefined, 'it', []));
    }

    if (support > quotes.length) box.appendChild(el('li', 'micro', `+${support - quotes.length} more`));
    li.appendChild(box);
  });

  return btn;
}

// A chip's or Search's summary in the panel: its drafts as the model writes,
// then the checked summary (most-backed first), or a cached one at once.
function mountChipSummary() {
  const verdict = el('div', 'verdict');
  const ul = el('ul', 'highlights');
  chipBody.replaceChildren(verdict, ul);
  const bullets = bulletsIn(ul);

  return (summary: SummaryDraft, checked = false) => {
    renderMarkdown(verdict, summary.verdict);

    if (!checked) return bullets.draft(bulletsOf(summary, false));
    void bullets.settle(bulletsOf(summary, true));

    if (!bulletsOf(summary, true).length) ul.remove();
  };
}

const renderChipSummary = (summary: Summary) => mountChipSummary()(summary, true);

async function onHighlightClick(h: UiChip) {
  if (!currentPlace()) return;

  if (activePanel?.kind === 'highlight' && activePanel.chip.token === h.token) {
    closeChipPanel();

    return;
  }

  showChipPanel(h);

  if (h.reviews) return;
  chipBody.replaceChildren(el('div', 'chip-loading', 'loading reviews…'));
  await ensureHighlightReviews(h);

  if (activePanel?.kind !== 'highlight' || activePanel.chip !== h) return;
  setPanelTitle(h.label.toUpperCase(), { scorePct: h.score?.scorePct ?? 0, trustedReviews: h.score?.trustedReviews ?? 0, stance: h.stance, of: h.of });
  renderReviewList(h.reviews ?? []);
}

async function summarizeActiveChip() {
  const h = activePanel?.kind === 'highlight' ? activePanel.chip : null;
  const epoch = currentPlace();

  if (!h || !epoch) return;
  chipSummarizeBtn.disabled = true;
  chipSummarizeBtn.textContent = 'SUMMARIZING…';
  setStatus(`Summarizing "${h.label}"…`);
  const t0 = Date.now();

  try {
    let draw: ReturnType<typeof mountChipSummary> | undefined;
    const body: HighlightSummaryRequest = { featureId: epoch.featureId, token: h.token, stream: true };

    // A pooled chip's summary reads both review sets, as its list shows them.
    if (h.pooled) body.reviewTexts = textReviewsFor(h.reviews ?? []);
    const data = await streamSummary('/api/highlight-summary', body, (draft) => { if (epoch.alive) (draw ??= mountChipSummary())(draft); });

    if (!epoch.alive) return;

    if (data.summary) {
      (draw ?? mountChipSummary())(data.summary, true);
      chipSummarizeBtn.disabled = false;
      chipSummarizeBtn.textContent = 'SHOW REVIEWS';
      setStatus(`"${h.label}" summarized${data.cached ? ' (cached)' : ` in ${((Date.now() - t0) / 1000).toFixed(1)}s`}`);
    }
  } catch (e) {
    setStatus(e instanceof Error ? e.message : String(e), true);
    chipSummarizeBtn.disabled = false;
    chipSummarizeBtn.textContent = 'SUMMARIZE';
  }
}

async function summarizeActiveSearch() {
  const r = activePanel?.kind === 'search' ? activePanel.result : null;
  const epoch = currentPlace();

  if (!r || !epoch) return;
  chipSummarizeBtn.disabled = true;
  chipSummarizeBtn.textContent = 'SUMMARIZING…';
  setStatus(`Summarizing "${r.query}"…`);
  const t0 = Date.now();

  try {
    let result: SearchResult | null = null;
    let cached = false;
    let draw: ReturnType<typeof mountChipSummary> | undefined;
    const drafts = smoothDrafts((draft) => { if (epoch.alive) (draw ??= mountChipSummary())(draft); });

    try {
      for await (const evt of streamNdjson<SearchEvent>('/api/search', {
        featureId: epoch.featureId, query: r.query, summarize: true,
      } satisfies SearchRequest)) {
        if (!epoch.alive) return;

        if (evt.type === 'search') {
          result = evt.result;
          cached = evt.cached;
        } else if (evt.type === 'summary-draft') {
          drafts.push(evt.summary);
        } else if (evt.type === 'search-summary') {
          drafts.stop();

          if (result) {
            result.summary = evt.summary;
            activePanel = { kind: 'search', result };
          }

          (draw ?? mountChipSummary())(evt.summary, true);
        }
      }
    } finally {
      drafts.stop();
    }

    chipSummarizeBtn.disabled = false;
    chipSummarizeBtn.textContent = result?.summary ? 'SHOW REVIEWS' : 'SUMMARIZE';

    if (result?.summary) {
      setStatus(`"${r.query}" summarized${cached ? ' (cached)' : ` in ${((Date.now() - t0) / 1000).toFixed(1)}s`}`);
    }
  } catch (e) {
    setStatus(e instanceof Error ? e.message : String(e), true);
    chipSummarizeBtn.disabled = false;
    chipSummarizeBtn.textContent = 'SUMMARIZE';
  }
}

async function runSearch(query: string, force = false) {
  const epoch = currentPlace();

  if (!epoch || !query.trim()) return;
  searchBtn.disabled = true;
  setStatus(`Searching "${query}"…`);
  const t0 = Date.now();

  try {
    for await (const evt of streamNdjson<SearchEvent>('/api/search', {
      featureId: epoch.featureId, query, force,
    } satisfies SearchRequest)) {
      if (!epoch.alive) return;

      if (evt.type === 'search-progress') {
        // Per-page progress: same `Searching "x" · N reviews · P%` shape so
        // the user sees the search count climb instead of staring at a fixed
        // spinner.
        setStatus(`Searching "${query}" · ${evt.totalReviews} reviews`);
      } else if (evt.type === 'search') {
        showSearchPanel(evt.result);
        const o = opinionsFor(evt.result);
        const said = o ? (o.sparse ? mentionsText(o.mentions) : `${o.share}% praise · net ${signedNet(o.net)}`) : `${evt.result.scorePct}%`;
        setStatus(
          evt.cached
            ? `"${query}" cached · ${evt.result.totalReviews} reviews · ${said}`
            : `"${query}" · ${evt.result.totalReviews} reviews · ${said} in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
        );
      }
    }
  } catch (e) {
    setStatus(e instanceof Error ? e.message : String(e), true);
  } finally {
    searchBtn.disabled = false;
  }
}

// The server harvests a cold place's topic chips in the background (the preview
// RPC serves them only intermittently). Asked to `wait`, it holds the request
// open through the harvest and streams the chips the moment they land. A held
// stream that closes without chips found none: ask once more, unforced, for the
// verdict — a topic-less place 404s, a failed harvest gets another go. A server
// that answers 202 `pending` instead is polled on a bounded schedule until the
// chips stream or it 404s. The place epoch supersedes an in-flight request when
// the place is re-looked-up or refreshed — the fetch/sleep awaits bail on a bump.
// The poll budget must outlast the server's warm budget (15 rounds of 3 preview
// shots, spaced 2.5s — roughly 75-100s wall clock). At the old 12 × 3.5s ≈ 42s
// the client gave up mid-warm, so chips that landed at t=60s were never shown:
// the row just vanished with no message and no way to ask again.
const HIGHLIGHTS_MAX_REPOLLS = 34;
const HIGHLIGHTS_REPOLL_MS = 3500;

async function loadHighlights(force = false) {
  const epoch = currentPlace();

  if (!epoch) return;
  const featureId = epoch.featureId;
  const superseded = () => !epoch.alive;
  showHighlightsLoading(force ? 'refreshing…' : 'loading highlights…');
  highlightsRefreshBtn.hidden = true;

  for (let attempt = 0; ; attempt++) {
    try {
      const resp = await fetchWithRetry('/api/highlights', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureId, force, wait: true } satisfies HighlightsRequest),
      });

      if (superseded()) return;
      const ct = resp.headers.get('content-type') ?? '';

      if (resp.ok && ct.includes('ndjson') && resp.body) {
        const found = await consumeHighlightStream(resp.body, superseded);

        if (superseded()) return;

        if (found) {
          highlightsRefreshBtn.hidden = false;

          return;
        }

        if (attempt > 0) return giveUpOnHighlights('still looking for topics — refresh to retry');
        force = false;
        continue;
      }

      if (!ct.includes('json')) throw new Error(`server returned ${resp.status}${resp.statusText ? ' ' + resp.statusText : ''}`);
      // SAFETY: /api/highlights answers anything but its ndjson stream with a
      // json() HighlightsResponse (server.ts).
      const data = await resp.json() as HighlightsResponse;

      if (data.pending) {
        // Out of patience, but the place isn't topic-less — the harvest just
        // hasn't hit a populated response yet. Leave a retry the user can take.
        if (attempt >= HIGHLIGHTS_MAX_REPOLLS) return giveUpOnHighlights('still looking for topics — refresh to retry');
        showHighlightsLoading('finding topics…');
        await new Promise((r) => setTimeout(r, HIGHLIGHTS_REPOLL_MS));

        if (superseded()) return;
        continue;
      }

      if (!resp.ok) {
        if (resp.status === 404) {
          renderHighlights([]);

          return;
        } // no topic chips for this place

        throw new Error(data.error || `request failed (${resp.status})`);
      }

      if (data.highlights?.length) showHighlights(data.highlights);
      else renderHighlights([]);

      return;
    } catch (e) {
      if (!superseded()) giveUpOnHighlights(`couldn't load highlights — ${e instanceof Error ? e.message : String(e)}`);

      return;
    }
  }
}

// Dead end with a way out: the row keeps a message instead of disappearing, and
// REFRESH stays live so a failed harvest is one click from being retried (the
// server treats a forced request as "re-harvest even if you marked this place
// topic-less").
function giveUpOnHighlights(msg: string) {
  showHighlightsLoading(msg);
  highlightsRefreshBtn.hidden = false;
}

function showHighlights(highlights: UiChip[]) {
  renderHighlights(highlights);
  highlightsRefreshBtn.hidden = false;
}

// /api/lookup returns highlights without per-chip review bodies — a chip's are
// fetched here, just its own, the first time a user opens it, and kept on the
// chip so the next click is instant.
async function ensureHighlightReviews(h: UiChip): Promise<void> {
  const epoch = currentPlace();

  if (!epoch || h.reviews) return;

  // Keyed on the epoch: a click on place B must not await — or adopt — a
  // request that was issued for place A.
  return epoch.once(`highlight-reviews:${h.token}`, async () => {
    const resp = await fetchWithRetry('/api/highlights', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featureId: epoch.featureId, token: h.token } satisfies HighlightsRequest),
    });

    if (!epoch.alive) return;
    const ct = resp.headers.get('content-type') ?? '';

    if (!resp.ok || !ct.includes('json')) return;
    // SAFETY: /api/highlights answers a token request with a json() HighlightsResponse (server.ts).
    const data = await resp.json() as HighlightsResponse;

    if (!epoch.alive) return;
    const full = data.highlights?.find((c) => c.token === h.token);
    h.reviews ??= full?.reviews;
    h.stances ??= full?.stances;
  });
}

// Resolves to whether any chips came: a held stream (see loadHighlights) closes
// without them when the harvest found none. It can outlast the place it was asked
// for, so it stops painting once that place is superseded.
async function consumeHighlightStream(body: ReadableStream<Uint8Array>, superseded: () => boolean): Promise<boolean> {
  const chipMap = new Map<string, UiChip>();
  let lastFailures = 0;

  for await (const evt of readNdjson<HighlightEvent>(body)) {
    if (superseded()) return false;

    switch (evt.type) {
      case 'pending':
        showHighlightsLoading('finding topics…');
        break;
      case 'chips':
        chipMap.clear();

        for (const c of evt.chips) chipMap.set(c.token, { ...c, state: 'loading' });
        renderHighlights([...chipMap.values()]);
        break;
      case 'chip':
        chipMap.set(evt.highlight.token, { ...evt.highlight, state: 'done' });
        renderHighlights([...chipMap.values()]);
        break;
      case 'chip-error': {
        const existing = chipMap.get(evt.token) ?? { token: evt.token, label: evt.label, count: 0 };
        chipMap.set(evt.token, { ...existing, state: 'error', error: evt.error });
        renderHighlights([...chipMap.values()]);
        break;
      }

      case 'done':
        lastFailures = evt.failures;
        renderHighlights([...chipMap.values()]);
        break;
      case 'error':
        throw new Error(evt.error || 'highlights failed');
    }
  }

  if (lastFailures > 0) {
    setStatus(`${lastFailures} highlight${lastFailures === 1 ? '' : 's'} failed — refresh to retry`, true);
  }

  return chipMap.size > 0;
}

const DEFAULT_TITLE = document.title;

// Pure render: header, score numbers, freshness, histogram-derived overall.
// Safe to re-run on revalidate (no UI state reset) so the freshness label and
// score can update in place when the server pushes a `refreshed` event.
// Paints whichever subset of {place, preview, score} is currently in hand.
// Called both with full data (cache-hit `lookup` event, cache-miss `score`
// event) and partial data (cache-miss `place` / `preview` / `score-progress`).
// Missing fields render as em-dashes / hidden blocks so the user sees a
// stable layout that fills in instead of swapping wholesale.
type PaintData = {
  name?: string;
  featureId?: string;
  score?: PartialScore | LookupScore;
  histogram?: number[] | null;
  overallPct?: number | null;
  meta?: PlaceMeta | null;
  resolvedUrl?: string;
};

function paintScore(data: PaintData) {
  const featureId = data.score?.featureId ?? data.featureId;
  const displayName = data.meta?.canonicalName || data.name || '(unnamed place)';

  // Removals are weighed against the place's own review count, so the penalty
  // holds still whatever our scrape depth. The histogram is the same total
  // Google shows; googleReviewCount backs it up until the preview lands.
  const { pct: displayPct, adjusted } = displayScore({
    score: data.score ?? 0,
    histogram: data.histogram,
    googleReviewCount: data.meta?.googleReviewCount,
    removedReviews: data.meta?.removedReviews,
  });

  // SAFETY: #name is an <a> in index.html.
  const nameEl = $('name') as HTMLAnchorElement;
  nameEl.textContent = displayName;

  if (data.resolvedUrl) nameEl.href = data.resolvedUrl;
  else if (featureId) nameEl.href = `https://www.google.com/maps?q=&ftid=${featureId}`;
  document.title = data.score
    ? `${displayName} · ${displayPct}% · TrueScore`
    : `${displayName} · TrueScore`;
  renderPlaceMeta(data.meta ?? undefined);
  $('scoreLabel').textContent = adjusted ? 'SCORE · ADJUSTED' : 'SCORE';

  if (data.score && 'latestReviewTs' in data.score) renderFreshness(data.score.latestReviewTs);
  const pctEl = $('scorePct');

  if (data.score) {
    pctEl.textContent = `${displayPct}`;
    pctEl.className = `score-num ${scoreClass(displayPct)}`;

    const trustedPct = data.score.totalReviews
      ? Math.round((data.score.trustedReviews / data.score.totalReviews) * 100)
      : 0;

    $('reviewsLabel').textContent =
      `${data.score.totalReviews} · ${data.score.trustedReviews} (${trustedPct}%)`;
    // A sort with no reviews (yet) has no score — '—', never a confident 0%.
    const sortPct = (s: SortStats) => (s.totalReviews ? `${s.scorePct}%` : '—');
    $('relevantPct').textContent = sortPct(data.score.relevant);
    $('newestPct').textContent = sortPct(data.score.newest);
    const delta = data.score.newest.scorePct - data.score.relevant.scorePct;
    const deltaEl = $('newestDelta');

    if (data.score.newest.trustedReviews === 0 || data.score.relevant.trustedReviews === 0) {
      deltaEl.textContent = '';
    } else {
      deltaEl.textContent = delta === 0 ? '' : `${delta > 0 ? '+' : ''}${delta}`;
      deltaEl.className = `delta ${delta > 0 ? 'pos' : delta < 0 ? 'neg' : ''}`;
    }

    currentMergedPct = data.score.scorePct;
    currentDisplayPct = displayPct;
  } else {
    pctEl.textContent = '—';
    pctEl.className = 'score-num';
    $('reviewsLabel').textContent = '—';
    $('relevantPct').textContent = '—';
    $('newestPct').textContent = '—';
    $('newestDelta').textContent = '';
  }

  renderOverallScore(data.histogram ?? null);
  // No score, no delta — "−70% vs overall" beside a '—' measured nothing.
  renderOverall(data.score ? data.overallPct ?? null : null, displayPct);
}

// One-time setup for a new lookup: show the result panel, wipe the previous
// place's data, prep skeletons. Both the cache-hit `lookup` event and the
// cache-miss `place` event flow through this before painting whatever data
// they have. Subsequent `score-progress` / `preview` ticks just re-paint.
function initResultPanel(featureId: string, resolvedUrl?: string) {
  preferredBy = undefined;
  result.hidden = false;
  document.body.dataset.state = 'scored';
  delete document.body.dataset.shared;
  beginPlace(featureId);
  activePanel = null;
  answerEl.textContent = '';
  questionInput.value = '';
  renderValue();
  $('verdict').textContent = '';
  resummarizeBtn.hidden = true;
  currentHighlights = [];
  topicsNote = null;
  clearScored('standouts');
  clearScored('alternatives');
  chipPanel.hidden = true;
  highlightsListEl.style.display = '';
  searchForm.hidden = false;
  searchInput.value = '';
  searchRefreshBtn.hidden = true;
  highlightsList.replaceChildren();
  freshBullets();
  chipBody.replaceChildren();
  // Wipe the previous place's meta/freshness so a fresh-lookup sequence
  // doesn't show stale photo + address until `preview` lands.
  renderPlaceMeta(undefined);
  renderFreshness(null);
  const shareUrl = resolvedUrl ?? urlInput.value;

  if (shareUrl) {
    const next = `?url=${encodeURIComponent(shareUrl)}`;

    if (location.search !== next) history.replaceState(null, '', next);
  }
}

function renderScore(data: LookupPayload) {
  initResultPanel(data.score.featureId, data.resolvedUrl);
  paintScore(data);
}

function flashIfChanged(el: HTMLElement, prev: string) {
  if (el.textContent === prev) return;
  el.classList.remove('flash');
  void el.offsetWidth; // restart animation
  el.classList.add('flash');
}

// `current` is false once a newer lookup (or goHome) superseded this one: its
// remaining events are dropped, so a late `refreshed` can't paint place A over B.
async function consumeLookupStream(body: ReadableStream<Uint8Array>, t0: number, current: () => boolean, url: string, signal: AbortSignal): Promise<void> {
  const freshnessLabel = $('freshnessLabel');
  // Accumulator for cache-miss progressive events. The server emits these in
  // arbitrary order (preview lands ~500ms-1s, score-progress every 1-2s) so
  // we merge each into `acc` and repaint with whatever's accumulated so far.
  const acc: PaintData = {};
  let cachedTotal = 0;
  let refreshed = false;
  let summaryKicked = false;
  // A provisional score is already on screen, so per-page scrape progress must
  // not repaint over it — a settled 412-review number would be replaced by
  // page 1's 20-review guess and jitter back. Progress shows in the status
  // line instead, and the final `score` event does the repaint.
  let provisional = false;
  const drawShared = drawSharedResult(sharedResult, url, signal);
  let tallyPending = false;

  try {
    for await (const evt of readNdjson<LookupEvent | SharedLookupEvent>(body)) {
      if (!current()) return;

      if (evt.type === 'shared-pending') continue;

      if (evt.type === 'item' || evt.type === 'list' || evt.type === 'thread') {
        endPlace();
        result.hidden = true;
        sharedResult.hidden = false;
        document.body.dataset.state = 'shared';
        document.body.dataset.shared = '';
        tallyPending = evt.type === 'thread';
        setStatus('');
        drawShared(evt);
      } else if (evt.type === 'tally') {
        if (evt.event.type === 'done' || evt.event.type === 'error') tallyPending = false;
        drawShared(evt);
      } else if (evt.type === 'lookup') {
        const scoreMs = Date.now() - t0;
        cachedTotal = evt.score.totalReviews;
        renderScore(evt);
        freshnessLabel.classList.add('rechecking');
        const epoch = currentPlace();

        if (epoch && evt.overallPct == null) fetchHistogramFor(epoch, currentDisplayPct);

        if (evt.highlights?.length && evt.summary) topicsHeldUntil = Date.now() + TOPICS_HOLD_MS;

        if (evt.summary && epoch) {
          renderSummary(evt.summary, epoch);
          setStatus(`Cached · ${scoreMs}ms`);
        } else if (epoch) {
          setStatus(`Score in ${(scoreMs / 1000).toFixed(1)}s · summarizing…`);
          fetchSummaryFor(epoch).then((sum) => {
            if (!refreshed && epoch.alive) {
              setStatus(sum.ok ? `Done in ${((Date.now() - t0) / 1000).toFixed(1)}s` : 'Summary failed', !sum.ok);
            }
          });
        }

        if (evt.highlights?.length) showHighlights(evt.highlights);
        else loadHighlights();
      } else if (evt.type === 'refreshed') {
        refreshed = true;
        freshnessLabel.classList.remove('rechecking');
        const prevFresh = freshnessLabel.textContent ?? '';
        const prevScore = $('scorePct').textContent ?? '';
        const prevReviews = $('reviewsLabel').textContent ?? '';
        paintScore(evt);
        flashIfChanged(freshnessLabel, prevFresh);
        flashIfChanged($('scorePct'), prevScore);
        flashIfChanged($('reviewsLabel'), prevReviews);

        if (currentHighlights.length) {
          renderHighlights(currentHighlights);

          if (activePanel?.kind === 'highlight') setActiveChip(activePanel.chip.token);
        }

        const diff = evt.score.totalReviews - cachedTotal;
        const diffMsg = diff > 0 ? ` (+${diff} new)` : '';
        setStatus(`Updated with fresh reviews${diffMsg}`);
      } else if (evt.type === 'highlights-refreshed') {
        if (evt.highlights?.length) showHighlights(evt.highlights);
      } else if (evt.type === 'place') {
        // First event on a cache-miss lookup: clear the panel, swap in the
        // name immediately so the user gets visual confirmation while the
        // preview + score scrapes are still pending.
        initResultPanel(evt.featureId, evt.resolvedUrl);
        acc.name = evt.name;
        acc.featureId = evt.featureId;
        acc.resolvedUrl = evt.resolvedUrl;
        paintScore(acc);
        setStatus('Reading reviews…');
      } else if (evt.type === 'provisional') {
        // Contributed by an extension that already scored this place. Painted
        // like a cached result — number up front, `rechecking` on the freshness
        // label — while our own scrape runs underneath.
        provisional = true;
        acc.score = evt.score;
        paintScore(acc);
        freshnessLabel.classList.add('rechecking');
        setStatus('Extension score · rechecking…');
      } else if (evt.type === 'preview') {
        // Histogram + meta arrive together off a single preview RPC, usually
        // well before scorePlace finishes. Paint them in place.
        acc.histogram = evt.histogram;
        acc.overallPct = evt.overallPct;
        acc.meta = evt.meta ?? null;
        paintScore(acc);
      } else if (evt.type === 'score-progress') {
        // Every page of either sort. The number visibly settles as both
        // sorts converge — same UX as the extension's per-page repaint.
        if (provisional) {
          setStatus(`Rechecking · ${evt.score.totalReviews} reviews so far…`);
        } else {
          acc.score = evt.score;
          paintScore(acc);
          setStatus(`Scoring · ${evt.score.totalReviews} reviews so far…`);
        }
      } else if (evt.type === 'score') {
        // `throttled`: the server refused to cache this scrape — no reviews, or
        // one sort empty, for a place that has them — so it is not a score. With
        // a provisional score on screen, keep it and say the recheck failed
        // (summary + highlights still kick off below, from the contribution).
        // Without one, clear the progress numbers and stop: there's nothing to
        // summarize, and the session banner (re-checked after the lookup) says why.
        const throttled = evt.throttled;

        if (throttled && !provisional) {
          acc.score = undefined;
          paintScore(acc);
          setStatus("Google didn't return this place's reviews — try again in a moment", true);
          continue;
        }

        if (!throttled) {
          acc.score = evt.score;
          const prevScore = $('scorePct').textContent ?? '';
          const prevReviews = $('reviewsLabel').textContent ?? '';
          paintScore(acc);
          renderFreshness(evt.score.latestReviewTs);

          // Flash only what the rescrape actually moved, so a provisional score
          // the scrape agreed with settles silently.
          if (provisional) {
            flashIfChanged($('scorePct'), prevScore);
            flashIfChanged($('reviewsLabel'), prevReviews);
          }
        }

        if (provisional) freshnessLabel.classList.remove('rechecking');
        const epoch = currentPlace();

        // Kick off summary + highlights now that we know the place is real
        // and the score has settled. Idempotent (summaryKicked guards reruns
        // if a future server change ever re-emits `score`).
        if (!summaryKicked && epoch) {
          summaryKicked = true;
          loadHighlights();

          if (throttled) setStatus('Recheck came back empty — showing the extension score', true);
          else setStatus(`Score in ${(evt.fetchMs / 1000).toFixed(1)}s · summarizing…`);
          fetchSummaryFor(epoch).then((sum) => {
            if (throttled || !epoch.alive) return;
            setStatus(sum.ok ? `Done in ${((Date.now() - t0) / 1000).toFixed(1)}s` : 'Summary failed', !sum.ok);
          });
        }
      } else if (evt.type === 'error') {
        throw new Error(evt.error || 'lookup failed');
      }
    }

    if (tallyPending) throw new Error('The Reddit Tally was interrupted. Try again.');
  } catch (error) {
    if (!current()) return;

    if (!tallyPending) throw error;
    drawShared({ type: 'tally', event: { type: 'error', error: error instanceof Error ? error.message : String(error) } });
  } finally {
    if (current()) freshnessLabel.classList.remove('rechecking');
  }
}

function renderHoursToday(meta: PlaceMeta | undefined) {
  const hoursEl = $('placeHours');
  const hoursStatusEl = $('placeHoursStatus');
  const hoursTodayEl = $('placeHoursToday');
  const week = meta?.hoursWeek;

  if (!week?.length) {
    hoursEl.hidden = true;

    return;
  }

  const { day, hour } = localHourInTz(meta?.timezone);
  const on = (d: number) => week.find((h) => WEEKDAYS.findIndex((w) => w === h.day) === d);
  const today = on(day) ?? week[0];
  const open = isOpenNow(today, hour, on((day + 6) % 7));
  const status = open === true ? 'open' : open === false ? 'closed' : null;
  hoursStatusEl.className = `place-hours-status ${status ?? ''}`;
  hoursStatusEl.textContent = status ? status.toUpperCase() : '';
  hoursStatusEl.hidden = status === null;

  const hoursLabel = slotsOf(today).map(([o, c]) => `${formatHourLabel(o)}–${formatHourLabel(c)}`).join(', ')
    || (today?.label ?? '');

  hoursTodayEl.textContent = hoursLabel && today ? `${today.day.slice(0, 3)} · ${hoursLabel}` : '';
  hoursEl.hidden = false;
}

function renderPlaceMeta(meta: PlaceMeta | undefined) {
  // SAFETY: #placePhoto is an <img> in index.html.
  const photoEl = $('placePhoto') as HTMLImageElement;
  const metaRow = $('placeMetaRow');
  const googleEl = $('placeGoogle');
  const addressEl = $('placeAddress');

  if (meta?.photoUrl) {
    photoEl.src = meta.photoUrl;
    photoEl.hidden = false;
  } else {
    photoEl.removeAttribute('src');
    photoEl.hidden = true;
  }

  const showTag = (el: HTMLElement, text: string | undefined) => {
    if (text) { el.textContent = text; el.hidden = false; } else { el.hidden = true; }
  };

  showTag($('placeCategory'), meta?.category);
  showTag($('placePrice'), meta?.priceRange);

  if (meta?.googleRating != null) {
    googleEl.replaceChildren(el('span', 'star', '★'), el('span', undefined, meta.googleRating.toFixed(1)));

    if (meta.googleReviewCount != null) {
      googleEl.appendChild(el('span', 'count', ` · ${meta.googleReviewCount.toLocaleString()} on Google`));
    }

    googleEl.hidden = false;
  } else {
    googleEl.hidden = true;
  }

  metaRow.hidden = !(meta?.category || meta?.priceRange || meta?.googleRating != null) && $('placeOverallScore').hidden;
  showTag(addressEl, meta?.address);
  renderHoursToday(meta);
  renderRemovedReviews(meta);
}

// Google's own notice that reviews here were taken down after legal complaints.
// Takedowns are requested by the business, so what got removed skews negative —
// every score below is computed on the reviews that survived. Rendered above the
// score so it can't be missed, and linked to Google's explainer when it has one.
function renderRemovedReviews(meta: PlaceMeta | undefined) {
  // SAFETY: #placeRemoved is an <a> in index.html.
  const banner = $('placeRemoved') as HTMLAnchorElement;
  const removed = meta?.removedReviews;

  if (!removed) {
    banner.hidden = true;

    return;
  }

  $('placeRemovedText').textContent = removed.text;
  const est = removedCountEstimate(removed);
  banner.title = est
    ? `${removed.detail ?? removed.text}\nPenalty: ~${est.toLocaleString()} removals — the middle of Google's range — counted as 1★ reviews against this place's own review count.`
    : (removed.detail ?? removed.text);

  if (removed.url) banner.href = removed.url;
  else banner.removeAttribute('href');
  banner.hidden = false;
}

function renderFreshness(latestReviewTs: number | null) {
  const row = $('freshnessRow');

  if (!latestReviewTs) {
    row.hidden = true;

    return;
  }

  $('freshnessLabel').textContent = timeAgo(latestReviewTs);
  row.hidden = false;
}

function renderOverall(overallPct: number | null, mergedPct: number) {
  const el = $('overallDelta');

  if (overallPct == null) {
    el.textContent = '';

    return;
  }

  const diff = mergedPct - overallPct;
  const sign = diff > 0 ? '+' : '';
  el.textContent = `${sign}${diff}% vs overall`;
  el.className = `overall-delta ${diff > 0 ? 'pos' : diff < 0 ? 'neg' : ''}`;
}

function renderOverallScore(histogram: number[] | undefined | null) {
  const el = $('placeOverallScore');

  if (!histogram || !histogram.length) {
    el.hidden = true;

    return;
  }

  const score = overallScoreFromHistogram(histogram);
  el.textContent = `score ${score.toLocaleString()}`;
  el.hidden = false;
  $('placeMetaRow').hidden = false;
}

// `epoch` is the place this summary was requested for. It used to read the
// global featureId instead, so a summary that landed after the user pasted a
// second place painted place A's verdict into B — and then auto-searched A's
// praised items against B's featureId.
// Value for money on the Overpriced → Bargain rail: the word carries the
// verdict and the dot shows where it sits, both tinted by tone. "—" and no rail
// until a summary rates it.
function renderValue(rating?: number) {
  const word = $('valueForMoney');
  $('valueTrack').hidden = !rating;

  if (!rating) {
    word.textContent = '—';
    word.className = 'value-word';

    return;
  }

  const { label, tone, position } = valueForMoneyScale(rating);
  word.textContent = label;
  word.className = `value-word ${tone}`;
  const dot = $('valueDot');
  dot.className = `value-dot ${tone}`;
  dot.style.left = `${position * 100}%`;
}

// The place's bullets: drafted as a summary streams in, settled once it's
// checked, or settled at once for a cached one.
let mainBullets = bulletsIn(highlightsListEl);
let mainSummary: Summary | undefined;

// A fresh list, for another place or another writing of this one's summary.
function freshBullets() {
  mainSummary = undefined;
  mainBullets = bulletsIn(highlightsListEl);
}

function renderSummary(summary: Summary, epoch: PlaceEpoch) {
  if (!epoch.alive) return;
  mainSummary = summary;
  preferredBy = summary.preferredBy;
  renderValue(summary.valueForMoney);
  renderMarkdown($('verdict'), summary.verdict);
  resummarizeBtn.hidden = false;
  void mainBullets.settle(bulletsOf(summary, true, true));
  showScored('standouts', summary.items, epoch.featureId, summary.aliases);
  showScored('alternatives', summary.alternatives, epoch.featureId);
}

function renderSummaryError(msg: string) {
  freshBullets();
  $('verdict').textContent = `summary failed: ${msg}`;
  clearScored('standouts');
  clearScored('alternatives');
}

async function fetchHistogramFor(epoch: PlaceEpoch, mergedPct: number) {
  try {
    const data = await postJson<HistogramResponse>('/api/histogram', { featureId: epoch.featureId } satisfies HistogramRequest);

    if (!epoch.alive) return;

    if (data.overallPct != null) renderOverall(data.overallPct, mergedPct);

    if (data.histogram) renderOverallScore(data.histogram);
  } catch {}
}

async function fetchSummaryFor(epoch: PlaceEpoch, force = false): Promise<{ ok: boolean; ms: number }> {
  const t0 = Date.now();

  try {
    // It shows as it's written, from a fresh list of bullets.
    let drafting = false;

    const data = await streamSummary('/api/summarize', { featureId: epoch.featureId, force, stream: true } satisfies SummarizeRequest, (draft) => {
      if (!epoch.alive) return;

      if (!drafting) freshBullets();
      drafting = true;
      renderMarkdown($('verdict'), draft.verdict);
      mainBullets.draft(bulletsOf(draft, false));
    });

    if (!epoch.alive) return { ok: false, ms: Date.now() - t0 };

    if (data.error) {
      renderSummaryError(data.error);

      return { ok: false, ms: Date.now() - t0 };
    }

    if (data.summary) renderSummary(data.summary, epoch);
    void data.later.then((aliases) => { if (aliases && epoch.alive) applyAliases(aliases, epoch.featureId); });

    return { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    epoch.run(() => renderSummaryError(e instanceof Error ? e.message : String(e)));

    return { ok: false, ms: Date.now() - t0 };
  }
}

// Each submit is one lookup, and only the newest may paint. Back/Forward and the
// home tiles call requestSubmit() past the disabled button, so an older lookup's
// stream can still be open when a newer one starts.
let lookupSeq = 0;
let sharedActions = new AbortController();
const resetGoBtn = () => { goBtn.disabled = false; goBtn.textContent = 'Check link'; };

// index.html starts a shared ?url= link's lookup before this bundle has loaded;
// the first submit of that same link adopts it rather than asking again. One the
// network dropped is asked again the usual way.
declare global {
  // Both set by index.html's inline script, earlyLookup only for a shared link.
  interface Window { earlyLookup?: { url: string; response: Promise<Response> }; showLoading: (url: string) => void }
}

let { earlyLookup } = window;

const lookupResponse = (url: string): Promise<Response> => {
  const early = earlyLookup?.url === url ? earlyLookup.response : undefined;
  earlyLookup = undefined;
  const ask = () => postNdjson('/api/lookup', { url } satisfies LookupRequest);

  return early ? early.then(ndjsonResponse, ask) : ask();
};

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = urlInput.value.trim();

  if (!url) return;
  const seq = ++lookupSeq;
  const current = () => seq === lookupSeq;
  sharedActions.abort();
  sharedActions = new AbortController();
  const signal = sharedActions.signal;
  // Push a history entry for user-initiated nav so back/forward works. Skip
  // when already at this URL (initial load with ?url=, popstate replay, or
  // a duplicate submit).
  const nextSearch = `?url=${encodeURIComponent(url)}`;

  if (location.search !== nextSearch) history.pushState(null, '', nextSearch);

  if (!sharedResult.hidden) {
    sharedResult.hidden = true;
    sharedResult.replaceChildren();
    document.title = DEFAULT_TITLE;
  }

  window.showLoading(url);
  goBtn.disabled = true;
  goBtn.textContent = 'Checking…';

  try {
    // A connection that drops mid-stream (Safari's "Load failed": it left the
    // foreground, the network switched, a deploy restarted the server) is past
    // fetchWithRetry. The server finishes and caches the lookup anyway, so ask
    // again, once the page is back in view.
    for (let drops = 0; ; drops++) {
      const t0 = Date.now();

      try {
        const resp = await lookupResponse(url);
        await consumeLookupStream(resp.body!, t0, current, url, signal);
        break;
      } catch (e) {
        if (!(e instanceof TypeError) || drops === 2 || !current() || document.body.dataset.state === 'shared') throw e;

        if (document.hidden) await new Promise((r) => document.addEventListener('visibilitychange', r, { once: true }));
      }
    }
  } catch (e) {
    if (!current()) return;

    // The link stays in the form to try again, with the reason right under it.
    if (sharedResult.hidden) {
      document.body.dataset.state = 'failed';
      delete document.body.dataset.shared;
    }

    setStatus(e instanceof Error ? e.message : String(e), true);
  } finally {
    if (current()) resetGoBtn();
    // A lookup is when staleness surfaces (empty reviews) — re-check health so
    // the banner appears right when the user hits it.
    refreshSessionHealth();
  }
});

resummarizeBtn.addEventListener('click', async () => {
  const epoch = currentPlace();

  if (!epoch) return;
  resummarizeBtn.disabled = true;
  setStatus('Re-summarizing…');
  const { ok, ms } = await fetchSummaryFor(epoch, true);
  setStatus(ok ? `New summary in ${(ms / 1000).toFixed(1)}s` : 'Re-summarize failed', !ok);
  resummarizeBtn.disabled = false;
});

highlightsRefreshBtn.addEventListener('click', async () => {
  highlightsRefreshBtn.disabled = true;
  setStatus('Refreshing highlights…');
  await loadHighlights(true);
  setStatus('');
  highlightsRefreshBtn.disabled = false;
});

chipSummarizeBtn.addEventListener('click', () => {
  if (chipSummarizeBtn.textContent === 'SHOW REVIEWS') {
    renderReviewList(panelReviews() ?? []);
    chipSummarizeBtn.textContent = 'SUMMARIZE';

    return;
  }

  if (activePanel?.kind === 'highlight') summarizeActiveChip();
  else if (activePanel?.kind === 'search') summarizeActiveSearch();
});

// Search and Ask share a row: the toggle picks which form shows.
const askRow = $('askRow');

for (const btn of askRow.querySelectorAll<HTMLButtonElement>('.seg button')) {
  btn.addEventListener('click', () => {
    askRow.dataset.mode = btn.dataset.mode;

    for (const b of askRow.querySelectorAll('.seg button')) b.setAttribute('aria-pressed', String(b === btn));
    (btn.dataset.mode === 'ask' ? questionInput : searchInput).focus();
  });
}

searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = searchInput.value.trim();

  if (!q) return;
  runSearch(q, false);
});

searchInput.addEventListener('input', () => {
  searchRefreshBtn.hidden = !searchInput.value.trim();
});

searchRefreshBtn.addEventListener('click', () => {
  const q = searchInput.value.trim();

  if (!q) return;
  runSearch(q, true);
});

chipCloseBtn.addEventListener('click', closeChipPanel);

function goHome() {
  // Nothing is on screen to paint into, so any in-flight summary/search for the
  // place we just left must not land — nor any event of an in-flight lookup.
  endPlace();
  sharedActions.abort();
  lookupSeq++;
  resetGoBtn();
  delete document.body.dataset.state;
  delete document.body.dataset.shared;
  result.hidden = true;
  sharedResult.hidden = true;
  sharedResult.replaceChildren();
  urlInput.value = '';
  setStatus('');
  document.title = DEFAULT_TITLE;
  urlInput.focus();
  loadPlaces();
}

const openHome = () => {
  if (location.search) history.pushState(null, '', location.pathname);
  goHome();
};

$('brand').addEventListener('click', openHome);

$('checkAnother').addEventListener('click', openHome);

// Browser back/forward — route off the URL bar. Form submit checks
// location.search to avoid pushing a duplicate entry on replay.
window.addEventListener('popstate', () => {
  const u = new URLSearchParams(location.search).get('url');

  if (u) {
    urlInput.value = u;
    form.requestSubmit();
  } else {
    goHome();
  }
});

function renderPlaces() {
  placesList.replaceChildren();

  if (placesCache.length === 0) {
    placesSection.hidden = true;
    explainerEl.hidden = false;

    return;
  }

  placesSection.hidden = false;
  explainerEl.hidden = true;
  const list = placesExpanded ? placesCache : placesCache.slice(0, PLACES_TOP_N);

  for (const p of list) {
    const tile = el('button', 'place-tile');
    tile.type = 'button';
    tile.append(
      el('span', 'place-name', p.name),
      el('span', `place-score ${scoreClass(p.scorePct)}`, `${p.scorePct}`),
      el('span', 'place-age', timeAgo(p.lastAccessTs)),
    );

    if (p.adjusted) tile.title = 'Adjusted for removed reviews';
    tile.addEventListener('click', () => { urlInput.value = p.resolvedUrl; form.requestSubmit(); });
    placesList.appendChild(tile);
  }

  if (placesCache.length > PLACES_TOP_N) {
    placesToggle.hidden = false;
    placesToggle.textContent = placesExpanded ? 'SHOW LESS' : `SHOW ALL (${placesCache.length})`;
  } else {
    placesToggle.hidden = true;
  }
}

async function loadPlaces() {
  try {
    const data = await fetchJson<PlacesResponse>('/api/places');
    placesCache = data.places ?? [];
    renderPlaces();
  } catch (e) {
    console.error('[places]', e);
  }
}

placesToggle.addEventListener('click', () => {
  placesExpanded = !placesExpanded;
  renderPlaces();
});

chipAskForm.addEventListener('submit', (e) => { e.preventDefault(); askChipPanel(); });

askForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = questionInput.value.trim();
  const epoch = currentPlace();

  if (!q || !epoch) return;
  askBtn.disabled = true;
  setStatus('');

  try {
    await streamAsk(answerEl, q, { featureId: epoch.featureId }, epoch);

    if (epoch.alive) questionInput.value = '';
  } catch (e) {
    if (epoch.alive) setStatus(e instanceof Error ? e.message : String(e), true);
  } finally {
    askBtn.disabled = false;
  }
});

refreshSessionHealth();

// Poll so the banner clears (or appears) as the server's self-renewal heals or
// the session genuinely dies — not only on the next lookup.
setInterval(refreshSessionHealth, 30_000);

const sharedUrl = new URLSearchParams(location.search).get('url');

if (sharedUrl) {
  urlInput.value = sharedUrl;
  form.requestSubmit();
} else {
  loadPlaces();
}
