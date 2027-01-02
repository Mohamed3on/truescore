// Reddit: a Thread's Tally (CONTEXT.md). The Options its comments recommend or
// warn against, ranked by how many people take each side, in a drawer beside
// the thread, each opening onto the comments behind its count. Nothing runs
// until the post's "tally" link or Alt+T asks. Old reddit gets the link among
// the post's buttons and marks the counted comments in the thread; new Reddit a
// pill under the post and the drawer alone. At the drawer's foot, a box to ask
// the thread anything: answered from the same comments, citing the ones each
// answer rests on, and kept for the thread's next visit. Under the drawer's head,
// the question it tallies: the post's, or one of the user's own.
import { compareTally, countsInTally, mdToHtml, MIN_TALLY_PEOPLE, plainComment, QUOTE_CHARS, replaceChips, signedNet, speakersOf, STANCE_MARKS, syncNodes, tallyLeads, tallySides, threadFromListing, type ListedOption, type OptionTally, type Stance, type TallyCount, type TallyEvent, type Thread, type TitleTally } from '@truescore/gmaps-shared';
import { loadQAs, saveQA } from '../shared/qa-history';
import { askThread, requestTally, suggestQuestions, tallyReady } from '../shared/tally';
import { expectMount } from '../shared/breakage';
import { el } from '../shared/utils';

const button = (className: string, text?: string) => {
  // SAFETY: el creates the tag it's given, here a <button>.
  const b = el('button', className, text) as HTMLButtonElement;
  b.type = 'button';

  return b;
};

// `why`: a line on why people rate it as they do, once the server has written it;
// `maker`: the Option a title stands in for, among products.
type Row = { listed: ListedOption; tally?: OptionTally; why?: string; maker?: string };

// The shortcut, as the keyboard labels it.
const KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌥T' : 'Alt+T';

type View = 'people' | 'upvotes';

// Makers ranks the Options as listed; products ranks their titles on their own.
type Level = 'makers' | 'products';

const THREAD_PATH = /^\/r\/[^/]+\/comments\/([a-z0-9]+)/i;
const onThread = () => THREAD_PATH.test(location.pathname);

// Where the questions asked of this thread are kept (qa-history).
const qaKey = () => `ts-tally-${location.pathname.match(THREAD_PATH)?.[1]}`;

// Where the user's own Tally questions for it are kept, the last ten (qa-history).
const questionsKey = () => `${qaKey()}-question`;
const isOld = () => !!document.querySelector('.commentarea');

// The page's own comments: its `.json`, with its sort and count.
const threadUrl = () => {
  const u = new URL(location.href);
  u.pathname = `${u.pathname.replace(/\/?$/, '/')}.json`;
  u.searchParams.set('raw_json', '1');

  return u.toString();
};

let thread: Thread | null = null;
let rows: Row[] = [];
let phase: 'idle' | 'listing' | 'reading' | 'done' | 'error' = 'idle';
let failure = '';
let view: View = 'people';
let level: Level = 'makers';
let openKey: string | null = null;

// The Options first by people and by upvotes, once every one is counted.
let leads: Partial<Record<View, { key: string }>> = {};
let openTitle: string | null = null;
let stop: (() => void) | null = null;

// The user's own Tally question; empty tallies the one the comments answer,
// which the server works out and sends first (postQuestion).
let tallyQuestion = '';
let postQuestion = '';

// The questions the comments answer, for the thread under `suggestedFor`:
// asked when Suggest is pressed, and kept while a picked one
// re-tallies, so the others stay on offer.
let suggestedFor = '';
let suggested: string[] = [];

// A question asked of the thread, with its answer as far as it's written, or
// why it couldn't be.
type Turn = { q: string; a: string; done: boolean; error?: string };

let turns: Turn[] = [];
let stopAsk: (() => void) | null = null;

// ---- figures ----

const byStanding = (a: TallyCount, b: TallyCount) => compareTally(a, b, view);

const figures = (c: TallyCount) => {
  const [a, b] = tallySides(c, view);
  const box = el('span', 'ts-tally-fig');
  box.append(el('span', 'ts-up', `▲${a}`), el('span', 'ts-down', `▼${b}`), el('span', 'ts-net', signedNet(a - b)));
  box.title = `${c.for} for · ${c.against} against${c.mixed ? ` · ${c.mixed} mixed` : ''} (people) · ${c.upFor} upvotes for · ${c.upAgainst} against`;

  return box;
};

// ---- the thread itself ----

const commentEl = (id: string) =>
  document.querySelector<HTMLElement>(`.thing[data-fullname="t1_${id}"] > .entry, shreddit-comment[thingid="t1_${id}"]`);

// Old reddit: each comment speaking of the open Option (or title) gets its mark
// beside the author, as the drawer's receipts do.
const markThread = (reads: Record<string, Stance> | null, subject = '') => {
  for (const m of document.querySelectorAll('.ts-tally-mark')) m.remove();

  if (!reads || !isOld()) return;

  for (const [id, s] of Object.entries(reads)) {
    const tagline = commentEl(id)?.querySelector('.tagline');

    if (!tagline) continue;
    const m = el('span', `ts-tally-mark ts-${s}`, STANCE_MARKS[s].text);
    m.title = STANCE_MARKS[s].label(subject);
    tagline.append(m);
  }
};

// A receipt opens its comment: scrolled to and flashed when the page shows it,
// else its permalink (it sits behind "load more", or under a collapsed one).
const goTo = (id: string) => {
  const target = commentEl(id);

  if (target?.offsetParent) {
    target.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    target.classList.remove('ts-tally-flash');
    void target.offsetWidth;
    target.classList.add('ts-tally-flash');

    return;
  }

  const [, , sub, , post] = location.pathname.split('/');
  window.open(`${location.origin}/r/${sub}/comments/${post}/_/${id}/`, '_blank', 'noopener');
};

const receipts = (reads: Record<string, Stance>, subject: string) => {
  const byId = new Map(thread!.comments.map((c) => [c.id, c]));
  const rank = (s: Stance) => (s === 'mixed' ? 1 : 0);

  const ids = Object.keys(reads).filter((id) => byId.has(id))
    .sort((a, b) => rank(reads[a]!) - rank(reads[b]!) || byId.get(b)!.score - byId.get(a)!.score);

  const list = el('ul', 'ts-tally-receipts');

  for (const id of ids) {
    const c = byId.get(id)!, s = reads[id]!;
    const b = button('ts-tally-receipt');
    b.title = `${STANCE_MARKS[s].label(subject)} · open the comment`;
    const text = plainComment(c.body);
    b.append(el('span', `ts-tally-mark ts-${s}`, STANCE_MARKS[s].text), el('span', 'ts-pts', c.score),
      el('span', 'ts-quote', text.length > QUOTE_CHARS ? `${text.slice(0, QUOTE_CHARS)}…` : text));
    b.addEventListener('click', () => goTo(id));
    const li = el('li');
    li.append(b);
    list.append(li);
  }

  return list;
};

// ---- the drawer ----

// The drawer lives in a shadow root: old reddit's subreddit stylesheets (and
// RES) style buttons and lists page-wide, and restyled its rows on hover. The
// root takes the page's typeface through --ts-font and nothing else, and keeps
// the ledger's grammar: tabular figures, an uppercase micro-label, hairline
// rules, sentiment only on the figures (DESIGN.md).
const DRAWER_CSS = `:host { all: initial !important; }
.ts-tally {
  --ts-ground: #fff;
  --ts-ink: #222;
  --ts-ink-2: #555;
  --ts-ink-3: #888;
  --ts-good: #15803d;
  --ts-bad: #b91c1c;
  --ts-mixed: #a16207;
  --ts-line: #e3e3e3;
  --ts-hover: #f2f6fb;
  --ts-accent: #369;
  position: fixed;
  inset: 0 0 0 auto;
  z-index: 2147483000;
  box-sizing: border-box;
  width: min(380px, 100vw);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--ts-line) transparent;
  background: var(--ts-ground);
  color: var(--ts-ink);
  border-left: 1px solid var(--ts-line);
  box-shadow: -8px 0 32px rgba(0, 0, 0, 0.12);
  font-family: var(--ts-font, verdana, arial, helvetica, sans-serif);
  font-size: 12px;
  line-height: 1.45;
  display: flex;
  flex-direction: column;
}
.ts-tally > * { flex-shrink: 0; }
.ts-tally[hidden] { display: none; }
:host-context(.res-nightmode) .ts-tally,
:host-context(.theme-dark) .ts-tally {
  --ts-ground: #1a1a1b;
  --ts-ink: #ddd;
  --ts-ink-2: #aaa;
  --ts-ink-3: #808080;
  --ts-good: #4ade80;
  --ts-bad: #f87171;
  --ts-mixed: #e8b86d;
  --ts-line: #343536;
  --ts-hover: #26272a;
  --ts-accent: #8cb3d9;
  box-shadow: -8px 0 32px rgba(0, 0, 0, 0.45);
}

.ts-tally-top {
  position: sticky;
  top: 0;
  z-index: 1;
  display: grid;
  grid-template-columns: 1fr auto auto;
  align-items: center;
  gap: 4px 8px;
  padding: 12px 16px 10px;
  background: var(--ts-ground);
  border-bottom: 1px solid var(--ts-line);
}
.ts-tally-head { display: flex; align-items: center; gap: 8px; }
.ts-tally-label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--ts-ink-3);
}
.ts-tally-view { display: inline-flex; justify-self: end; border: 1px solid var(--ts-line); border-radius: 6px; overflow: hidden; }
.ts-tally-view[hidden] { display: none; }
.ts-tq { grid-row: 2; grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 4px 6px; }
.ts-tally-level { grid-row: 3; grid-column: 2; }
.ts-tally button { font: inherit; color: inherit; }
.ts-tally-seg,
.ts-tally-close,
.ts-tally-opt,
.ts-tally-title,
.ts-tally-receipt,
.ts-tally-retry,
.ts-cite,
.ts-sug-q,
.ts-suggest,
.ts-ask-send {
  all: unset;
  box-sizing: border-box;
  cursor: pointer;
}
.ts-tally-seg { padding: 2px 8px; font-size: 11px; color: var(--ts-ink-2); }
.ts-tally-seg[aria-pressed='true'] { background: var(--ts-hover); color: var(--ts-accent); font-weight: 700; }
.ts-tally-close { padding: 0 2px 2px 6px; font-size: 18px; line-height: 1; color: var(--ts-ink-3); }
@media (hover: hover) and (pointer: fine) { .ts-tally-close:hover { color: var(--ts-ink); } }
.ts-tally-keys { color: var(--ts-ink-3); font-size: 10px; }
.ts-tally-status { grid-column: 1 / -1; color: var(--ts-ink-3); font-variant-numeric: tabular-nums; }
.ts-tally-level:not([hidden]) ~ .ts-tally-status { grid-column: 1; }
.ts-tally-error { grid-column: 1 / -1; display: flex; align-items: baseline; gap: 10px; color: var(--ts-bad); }
.ts-tally-error:empty { display: none; }
.ts-tally-retry { color: var(--ts-accent); text-decoration: underline; }

.ts-tally-list { list-style: none; margin: 0; padding: 0; }
.ts-tally-row { border-bottom: 1px solid var(--ts-line); }
.ts-tally-lead { background: rgba(21, 128, 61, 0.1); }
.ts-tally-badge { display: block; color: var(--ts-good); font-size: 11px; }
.ts-tally-opt,
.ts-tally-title,
.ts-tally-receipt { display: flex; align-items: baseline; gap: 8px; width: 100%; }
.ts-tally-opt { padding: 8px 16px; flex-wrap: wrap; }
.ts-tally-why { flex-basis: 100%; color: var(--ts-ink-2); font-size: 11.5px; line-height: 1.4; }
.ts-tally-opt:disabled { cursor: default; }
@media (hover: hover) and (pointer: fine) {
  .ts-tally-opt:hover:not(:disabled),
  .ts-tally-title:hover,
  .ts-tally-receipt:hover { background: var(--ts-hover); }
}
.ts-tally-seg:focus-visible,
.ts-tally-close:focus-visible,
.ts-tally-opt:focus-visible,
.ts-tally-title:focus-visible,
.ts-tally-receipt:focus-visible,
.ts-tally-retry:focus-visible,
.ts-cite:focus-visible,
.ts-sug-q:focus-visible,
.ts-suggest:focus-visible,
.ts-ask-send:focus-visible { outline: 2px solid var(--ts-accent); outline-offset: -2px; }
.ts-tally-name { flex: 1; min-width: 0; font-weight: 700; overflow-wrap: anywhere; }
.ts-tally-opt[aria-expanded='true'] .ts-tally-name { color: var(--ts-accent); }
.ts-tally-maker { margin-left: 6px; font-weight: 400; color: var(--ts-ink-3); }
.ts-tally-fig { display: inline-flex; gap: 6px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.ts-up { color: var(--ts-good); }
.ts-down { color: var(--ts-bad); }
.ts-net { min-width: 3em; text-align: right; font-weight: 700; }
.ts-tally-pending { color: var(--ts-ink-3); font-style: italic; }

.ts-tally-detail { padding: 0 16px 10px; }
.ts-tally-titles { list-style: none; margin: 0 0 8px; padding: 0 0 8px; border-bottom: 1px dashed var(--ts-line); }
.ts-tally-title { padding: 4px 8px; border-radius: 4px; }
.ts-tally-title .ts-tally-name { font-weight: 400; }
.ts-tally-title[aria-pressed='true'] { background: var(--ts-hover); }
.ts-tally-title[aria-pressed='true'] .ts-tally-name { color: var(--ts-accent); }
.ts-tally-receipts { list-style: none; margin: 0; padding: 0; max-height: 360px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--ts-line) transparent; }
.ts-tally-receipt { align-items: flex-start; padding: 6px 8px; border-radius: 4px; }
.ts-pts { min-width: 2.2em; text-align: right; color: var(--ts-ink-3); font-variant-numeric: tabular-nums; }
.ts-quote { flex: 1; min-width: 0; color: var(--ts-ink-2); overflow-wrap: anywhere; }

.ts-tally-once > summary { padding: 10px 16px; cursor: pointer; }
.ts-tally-once .ts-tally-name { font-weight: 400; }
.ts-tally-mark { font-weight: 700; }
.ts-tally-mark.ts-praise { color: var(--ts-good); }
.ts-tally-mark.ts-complain { color: var(--ts-bad); }
.ts-tally-mark.ts-mixed { color: var(--ts-mixed); }

.ts-chat { padding: 0 16px; border-top: 1px solid var(--ts-line); }
.ts-chat:empty { display: none; }
.ts-chat-turn { padding: 12px 0; border-bottom: 1px solid var(--ts-line); }
.ts-chat-turn:last-child { border-bottom: 0; }
.ts-chat-q { font-weight: 700; overflow-wrap: anywhere; }
.ts-chat-a { margin-top: 4px; color: var(--ts-ink-2); overflow-wrap: anywhere; }
.ts-chat-a p, .ts-chat-a ul, .ts-chat-a ol { margin: 0 0 6px; }
.ts-chat-a ul, .ts-chat-a ol { padding-left: 18px; }
.ts-chat-a > :last-child { margin-bottom: 0; }
.ts-chat-a strong { color: var(--ts-ink); }
.ts-chat-reading { color: var(--ts-ink-3); font-style: italic; animation: ts-pulse 1.4s ease-in-out infinite; }
@keyframes ts-pulse { 50% { opacity: 0.45; } }
@media (prefers-reduced-motion: reduce) { .ts-chat-reading, .ts-ghost { animation: none; } }
.ts-chat-error { color: var(--ts-bad); }
.ts-cite {
  display: inline;
  margin: 0 1px;
  padding: 1px 4px;
  white-space: nowrap;
  border-radius: 4px;
  background: var(--ts-hover);
  color: var(--ts-accent);
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  vertical-align: 1px;
}
@media (hover: hover) and (pointer: fine) { .ts-cite:hover { background: var(--ts-accent); color: var(--ts-ground); } }
.ts-ask {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: flex;
  gap: 6px;
  margin-top: auto;
  padding: 10px 16px 12px;
  background: var(--ts-ground);
  border-top: 1px solid var(--ts-line);
}
.ts-ask-input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  padding: 6px 9px;
  border: 1px solid var(--ts-line);
  border-radius: 6px;
  background: var(--ts-ground);
  color: var(--ts-ink);
  font: inherit;
}
.ts-ask-input::placeholder { color: var(--ts-ink-3); }
.ts-ask-input:focus { outline: 2px solid var(--ts-accent); outline-offset: -1px; }
.ts-ask-send { padding: 6px 10px; border-radius: 6px; font-weight: 700; color: var(--ts-accent); }
@media (hover: hover) and (pointer: fine) { .ts-ask-send:hover:not(:disabled) { background: var(--ts-hover); } }
.ts-ask-send:disabled { cursor: default; color: var(--ts-ink-3); }
.ts-sug { flex-basis: 100%; display: grid; gap: 4px; }
.ts-sug:empty { display: none; }
.ts-sug-by { color: var(--ts-ink-3); font-size: 11px; }
.ts-sug-by b { color: var(--ts-ink-2); }
.ts-sug-q { padding: 5px 9px; border: 1px solid var(--ts-line); border-radius: 6px; overflow-wrap: anywhere; }
.ts-sug-q:hover,
.ts-sug-q[aria-pressed='true'] { background: var(--ts-hover); border-color: var(--ts-accent); }
.ts-sug-q[aria-pressed='true'] { color: var(--ts-accent); font-weight: 700; }
.ts-ghost { height: 26px; border-radius: 6px; background: var(--ts-hover); animation: ts-pulse 1.4s ease-in-out infinite; }
.ts-ghost:nth-child(3) { width: 80%; }
.ts-ghost:nth-child(4) { width: 62%; }
.ts-suggest { padding: 6px 9px; border-radius: 6px; font-weight: 700; color: var(--ts-accent); white-space: nowrap; }
.ts-suggest[hidden] { display: none; }
@media (hover: hover) and (pointer: fine) { .ts-suggest:hover:not(:disabled) { background: var(--ts-hover); } }
.ts-suggest:disabled { cursor: default; color: var(--ts-ink-3); font-weight: 400; }
`;

const host = el('div', 'ts-tally-host');
const shadow = host.attachShadow({ mode: 'open' });
const drawer = el('aside', 'ts-tally');

drawer.setAttribute('aria-label', 'Tally');

drawer.hidden = true;

const status = el('div', 'ts-tally-status');

status.setAttribute('aria-live', 'polite');

// A segmented switch over `values`; render() presses the one in force.
const segments = <T extends string>(values: T[], pick: (v: T) => void) => {
  const box = el('div', 'ts-tally-view');

  for (const v of values) {
    const b = button('ts-tally-seg', v);
    b.dataset.value = v;
    b.addEventListener('click', () => { pick(v); render(); });
    box.append(b);
  }

  return box;
};

const press = (box: HTMLElement, value: string) => {
  for (const b of box.querySelectorAll<HTMLElement>('button')) b.setAttribute('aria-pressed', String(b.dataset.value === value));
};

const viewSwitch = segments<View>(['people', 'upvotes'], (v) => { view = v; });
const levelSwitch = segments<Level>(['makers', 'products'], (v) => { level = v; });

levelSwitch.classList.add('ts-tally-level');

const list = el('ol', 'ts-tally-list');
const once = el('details', 'ts-tally-once');
const onceLabel = el('summary', 'ts-tally-label');
const onceList = el('ol', 'ts-tally-list');

once.append(onceLabel, onceList);

const failBox = el('div', 'ts-tally-error');
const chatLog = el('div', 'ts-chat');
const askForm = el('form', 'ts-ask');
const askInput = document.createElement('input');

askInput.className = 'ts-ask-input';

askInput.placeholder = 'Ask the thread…';

askInput.setAttribute('aria-label', 'Ask a question about this thread');

const askButton = button('ts-ask-send', 'Ask');

askButton.type = 'submit';

askForm.append(askInput, askButton);

// The question the Tally counts answers to: the one the comments answer, as
// the server worked it out, until the user asks their own. Offered in it: that one,
// then the user's recent ones; under it, once Suggest is pressed, Sonnet's
// questions the comments answer. Picking one tallies it.
const questionForm = el('form', 'ts-tq');
const questionInput = document.createElement('input');

questionInput.className = 'ts-ask-input';

questionInput.setAttribute('aria-label', 'The question to tally');

questionInput.setAttribute('list', 'ts-tq-recent');

const recentQuestions = el('datalist');

recentQuestions.id = 'ts-tq-recent';

const suggestButton = button('ts-suggest', '✦ Suggest');

suggestButton.title = 'Sonnet suggests questions the top comments answer';

const suggestions = el('div', 'ts-sug');

suggestions.setAttribute('aria-live', 'polite');

questionForm.append(questionInput, recentQuestions, suggestButton, suggestions);

const offerQuestions = () => {
  const key = questionsKey();
  const asked = !!thread && suggestedFor === key;
  const asking = asked && !suggested.length;
  suggestButton.hidden = asked && !asking;
  suggestButton.disabled = asking;
  suggestButton.textContent = asking ? 'Asking Sonnet…' : '✦ Suggest';

  if (asking) {
    suggestions.replaceChildren(el('span', 'ts-sug-by ts-chat-reading', 'Sonnet is reading the top comments…'), el('div', 'ts-ghost'), el('div', 'ts-ghost'), el('div', 'ts-ghost'));
  } else if (asked) {
    const by = el('span', 'ts-sug-by', ' suggests, from the top comments:');
    by.prepend(el('b', '', 'Sonnet'));
    suggestions.replaceChildren(by, ...suggested.map((q) => {
      const b = button('ts-sug-q', q);
      b.setAttribute('aria-pressed', String(q === tallyQuestion));
      b.addEventListener('click', () => { questionInput.value = q; tallyAsked(); });

      return b;
    }));
  } else {
    suggestions.replaceChildren();
  }

  void loadQAs(questionsKey()).then((qas) => recentQuestions.replaceChildren(...[...new Set([postQuestion, ...qas.map((e) => e.q)])].flatMap((q) => {
    const option = document.createElement('option');
    option.value = q;

    return q ? [option] : [];
  })));
};

// The box isn't rewritten while it's being typed in.
const showQuestions = () => {
  questionInput.placeholder = postQuestion || 'Working out the question…';

  if (shadow.activeElement !== questionInput) questionInput.value = tallyQuestion || postQuestion;
  offerQuestions();
};

const tallyAsked = () => {
  const q = questionInput.value.trim();
  tallyQuestion = q === postQuestion ? '' : q;

  if (tallyQuestion) void saveQA(questionsKey(), { q: tallyQuestion, a: '', ts: Date.now() });
  void start();
};

// Asked only when pressed, once a thread: they cost a model call, so a Tally
// read as it is costs none. A failure brings the button back.
suggestButton.addEventListener('click', () => {
  const key = questionsKey();

  if (!thread || suggestedFor === key) return;
  [suggestedFor, suggested] = [key, []];
  offerQuestions();
  suggestQuestions(thread, (e) => {
    if (suggestedFor !== key) return;

    if (e.type === 'questions') {
      suggested = e.questions;
    }

    if (e.type === 'error' || (e.type === 'questions' && !suggested.length)) suggestedFor = '';

    offerQuestions();
  });
});

questionForm.addEventListener('submit', (e) => { e.preventDefault(); tallyAsked(); });

questionInput.addEventListener('input', (e) => {
  if (!(e instanceof InputEvent) || e.inputType === 'insertReplacementText') tallyAsked();
});

{
  const head = el('div', 'ts-tally-head');
  const close = button('ts-tally-close', '×');
  close.setAttribute('aria-label', 'Close the tally (Esc)');
  close.addEventListener('click', () => toggleDrawer(false));
  const keys = el('span', 'ts-tally-keys', KEY);
  keys.title = `${KEY} opens and closes the tally, Esc closes it`;
  head.append(el('span', 'ts-tally-label', 'Tally'), keys);
  const top = el('div', 'ts-tally-top');
  top.append(head, viewSwitch, close, questionForm, levelSwitch, status, failBox);
  drawer.append(top, list, once, chatLog, askForm);
  shadow.append(el('style', '', DRAWER_CSS), drawer);
}

// Each row with what it was drawn from: one redrawn while it's pressed loses the click.
const rowEls = new Map<string, { li: HTMLElement; state: string }>();

const titleRow = (t: TitleTally) => {
  const b = button('ts-tally-title');
  b.setAttribute('aria-pressed', String(openTitle === t.key));
  b.append(el('span', 'ts-tally-name', t.name), figures(t.count));
  b.addEventListener('click', () => { openTitle = openTitle === t.key ? null : t.key; render(); });
  const li = el('li');
  li.append(b);

  return li;
};

const rowEl = (row: Row) => {
  const { listed, tally } = row;
  const isOpen = openKey === listed.key && !!tally;
  const firsts = tally ? (['people', 'upvotes'] as const).filter((by) => leads[by]?.key === tally.key) : [];
  const state = JSON.stringify([isOpen, isOpen && openTitle, view, firsts, row.why, row.maker, tally?.count]);
  const before = rowEls.get(listed.key);

  if (before?.state === state) return before.li;
  const li = before?.li ?? el('li', 'ts-tally-row');
  rowEls.set(listed.key, { li, state });
  li.classList.toggle('ts-tally-lead', firsts.length > 0);
  const head = button('ts-tally-opt');
  head.setAttribute('aria-expanded', String(isOpen));
  const name = el('span', 'ts-tally-name', listed.name);

  if (firsts.length) name.prepend(el('span', 'ts-tally-badge', `Most ${firsts.join(' and ')}`));

  if (row.maker && !listed.name.toLowerCase().includes(row.maker.toLowerCase())) name.append(el('span', 'ts-tally-maker', row.maker));
  head.append(name, tally ? figures(tally.count) : el('span', 'ts-tally-pending', 'reading…'));

  if (row.why) head.append(el('span', 'ts-tally-why', row.why));
  head.disabled = !tally;
  head.addEventListener('click', () => {
    openKey = isOpen ? null : listed.key;
    openTitle = null;
    render();
  });
  li.replaceChildren(head);

  if (isOpen) {
    const detail = el('div', 'ts-tally-detail');
    const counted = tally.titles.filter((t) => speakersOf(t.count) > 0).sort((a, b) => byStanding(a.count, b.count));

    if (counted.length) {
      const titles = el('ul', 'ts-tally-titles');
      titles.append(...counted.map(titleRow));
      detail.append(titles);
    }

    const title = tally.titles.find((t) => t.key === openTitle);
    detail.append(receipts(title?.reads ?? tally.reads, title?.name ?? listed.name));
    li.append(detail);
  }

  return li;
};

// An Option the model listed but no counted comment turns out to speak of isn't shown.
const shown = () => rows.filter((r) => !r.tally || speakersOf(r.tally.count) > 0);

// Products: each Option's titles in its place, ranked on their own; an Option
// with none spoken of stands as it is.
const products = (r: Row): Row[] => {
  const titles = r.tally?.titles.filter((t) => speakersOf(t.count) > 0) ?? [];

  return titles.length ? titles.map((t) => ({ listed: { key: t.key, name: t.name, titles: [] }, tally: { ...t, titles: [] }, maker: r.listed.name })) : [r];
};

const statusText = () => {
  const read = thread?.comments.filter(countsInTally).length ?? 0;
  const counted = rows.filter((r) => r.tally).length;
  const options = shown().length;

  if (phase === 'listing') return !thread ? 'Loading the comments…' : tallyQuestion || postQuestion ? `Listing the options in ${read} comments…` : 'Working out what the comments answer…';

  if (phase === 'reading') return counted < rows.length || !rows.length ? `Reading ${read} comments · ${counted} of ${rows.length} options counted…` : 'Summing up why each is rated as it is…';

  if (phase === 'done') return options ? `${options} options · ${read} comments` : `No options to tally in ${read} comments`;

  return '';
};

function render() {
  press(viewSwitch, view);
  press(levelSwitch, level);
  levelSwitch.hidden = !rows.some((r) => r.listed.titles.length);
  status.textContent = statusText();
  failBox.replaceChildren();

  if (phase === 'error') {
    const retry = button('ts-tally-retry', 'Try again');
    retry.addEventListener('click', () => void start());
    failBox.append(el('span', '', failure), retry);
  }

  const visible = level === 'products' && !levelSwitch.hidden ? shown().flatMap(products) : shown();
  const counted = visible.filter((r) => r.tally && speakersOf(r.tally.count) >= MIN_TALLY_PEOPLE).sort((a, b) => byStanding(a.tally!.count, b.tally!.count));
  const pending = visible.filter((r) => !r.tally);
  leads = pending.length ? {} : tallyLeads(counted.map((r) => r.tally!));
  const folded = visible.filter((r) => r.tally && speakersOf(r.tally.count) < MIN_TALLY_PEOPLE).sort((a, b) => byStanding(a.tally!.count, b.tally!.count));
  replaceChips(list, [...counted, ...pending].map((r) => ({ key: r.listed.key, el: rowEl(r) })));
  syncNodes(onceList, folded.map(rowEl));
  onceLabel.textContent = `Named by one person · ${folded.length}`;
  once.hidden = !folded.length;
  const open = visible.find((r) => r.listed.key === openKey)?.tally;
  const title = open?.titles.find((t) => t.key === openTitle);
  markThread(drawer.hidden ? null : title?.reads ?? open?.reads ?? null, title?.name ?? open?.name);
}

const onEvent = (e: TallyEvent) => {
  if (e.type === 'question') {
    if (!tallyQuestion) postQuestion = e.question;
    showQuestions();
  } else if (e.type === 'listed') {
    if (!rows.some((r) => r.listed.key === e.option.key)) rows.push({ listed: e.option });
    phase = 'reading';
  } else if (e.type === 'option') {
    const row = rows.find((r) => r.listed.key === e.option.key);

    if (row) row.tally = e.option;
  } else if (e.type === 'why') {
    const row = rows.find((r) => r.listed.key === e.key);

    if (row) row.why = e.text;
  } else if (e.type === 'done') {
    phase = 'done';
  } else if (e.type === 'error') {
    phase = 'error';
    failure = e.error;
  }

  render();
};

// ---- asking the thread ----

// The comments an answer cites ("[k3j9x2a]", several to a pair of brackets)
// become buttons onto them, numbered in the order it first cites them. An id
// the page didn't load stays as written.
const CITATION = /\[([a-z0-9]+(?:,\s*[a-z0-9]+)*)\]/gi;

const paintAnswer = (box: HTMLElement, text: string) => {
  const byId = new Map(thread?.comments.map((c) => [c.id, c]));
  const cited: string[] = [];
  const number = (id: string) => (cited.includes(id) ? cited.indexOf(id) : cited.push(id) - 1) + 1;
  box.innerHTML = mdToHtml(text).replace(CITATION, (written, ids: string) => {
    const known = ids.split(/,\s*/).filter((id) => byId.has(id));

    return known.length ? known.map((id) => `<button type="button" class="ts-cite" data-id="${id}">${number(id)}</button>`).join('') : written;
  });

  for (const b of box.querySelectorAll<HTMLButtonElement>('.ts-cite')) {
    const c = byId.get(b.dataset.id!)!;
    const quote = plainComment(c.body);
    b.title = `u/${c.author} · ${c.score} points — ${quote.length > QUOTE_CHARS ? `${quote.slice(0, QUOTE_CHARS)}…` : quote}`;
    b.addEventListener('click', () => goTo(c.id));
  }
};

const turnEl = (t: Turn) => {
  const box = el('div', 'ts-chat-turn');
  const answer = el('div', 'ts-chat-a');
  box.append(el('div', 'ts-chat-q', t.q), answer);

  if (t.error) answer.append(el('span', 'ts-chat-error', t.error));
  else if (t.a) paintAnswer(answer, t.a);
  else answer.append(el('span', 'ts-chat-reading', 'Reading the thread…'));

  return box;
};

function renderChat() {
  chatLog.replaceChildren(...turns.map(turnEl));
  askButton.disabled = !thread || !!stopAsk;
}

// The drawer follows an answer as it's written, unless the reader scrolled up.
const atFoot = () => drawer.scrollHeight - drawer.scrollTop - drawer.clientHeight < 24;

// Asks `q` with the questions answered before it, so a follow-up ("and for
// beginners?") reads as one. A finished answer is kept for the thread.
const ask = (q: string) => {
  const turn: Turn = { q, a: '', done: false };
  const chat = [...turns.filter((t) => t.done).map((t) => ({ question: t.q, answer: t.a })), { question: q }];
  turns.push(turn);
  stopAsk = askThread(thread!, chat, (e) => {
    const follow = atFoot();

    if (e.type === 'text') {
      turn.a += e.text;
      chatLog.lastElementChild?.replaceWith(turnEl(turn));
    } else {
      stopAsk = null;

      if (e.type === 'error') turn.error = e.error;
      else if (!turn.a.trim()) turn.error = 'The answer was cut off — try again';
      else { turn.done = true; void saveQA(qaKey(), { q, a: turn.a, ts: Date.now() }); }

      renderChat();
    }

    if (follow) drawer.scrollTop = drawer.scrollHeight;
  });
  renderChat();
  drawer.scrollTop = drawer.scrollHeight;
};

askForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = askInput.value.trim();

  if (!q || !thread || stopAsk) return;
  askInput.value = '';
  ask(q);
});

// Single-key page shortcuts (RES's, Reddit's own) see a key typed in the
// drawer as coming from its host, not an input: keys typed in the box stop at
// the window. Esc still closes the drawer.
for (const type of ['keydown', 'keypress', 'keyup'] as const) {
  window.addEventListener(type, (e) => {
    const typed = e.composedPath()[0];

    if ((typed === askInput || typed === questionInput) && e.key !== 'Escape') e.stopPropagation();
  }, true);
}

async function start() {
  stop?.();
  rows = [];
  rowEls.clear();
  openKey = openTitle = null;
  phase = 'listing';
  thread = null;
  render();
  renderChat();

  try {
    const res = await fetch(threadUrl(), { credentials: 'include' });

    if (!res.ok) throw new Error(`Reddit answered ${res.status}`);
    thread = threadFromListing(await res.json());
  } catch {
    phase = 'error';
    failure = "Couldn't load this thread's comments";
    render();

    return;
  }

  render();
  showQuestions();

  // The questions asked of it on earlier visits, oldest first.
  const asked = await loadQAs(qaKey());

  if (!turns.length) turns = asked.reverse().map((e) => ({ q: e.q, a: e.a, done: true }));
  renderChat();
  stop = requestTally(thread, onEvent, tallyQuestion || undefined);
}

function toggleDrawer(show = drawer.hidden || !host.isConnected) {
  if (!host.isConnected) {
    host.style.setProperty('--ts-font', getComputedStyle(document.body).fontFamily);
    document.body.append(host);
  }

  drawer.hidden = !show;

  if (show && phase === 'idle') void start();
  else render();
}

// ---- the way in ----

const LINK_CLASS = 'ts-tally-link';

const placeEntry = () => {
  if (!onThread() || document.querySelector(`.${LINK_CLASS}`)) return;
  const open = (e: Event) => { e.preventDefault(); toggleDrawer(); };
  const buttons = document.querySelector('#siteTable .thing.link .flat-list.buttons');

  if (buttons) {
    // SAFETY: el creates the tag it's given, here an <a>.
    const a = el('a', LINK_CLASS, 'tally') as HTMLAnchorElement;
    a.href = '#';
    a.title = `Tally the options this thread recommends (${KEY})`;
    a.addEventListener('click', open);
    const li = el('li');
    li.append(a);
    buttons.append(li);

    return;
  }

  const post = document.querySelector('shreddit-post');

  if (!post) return;
  const pill = button(`${LINK_CLASS} ts-tally-pill`, 'Tally the options');
  pill.title = KEY;
  pill.addEventListener('click', open);
  post.after(pill);
};

// A new thread in new Reddit's single-page app starts afresh.
let shownFor = location.pathname;

const sync = () => {
  if (location.pathname !== shownFor) {
    shownFor = location.pathname;
    stop?.();
    stop = null;
    stopAsk?.();
    stopAsk = null;
    turns = [];
    renderChat();
    tallyQuestion = postQuestion = '';
    phase = 'idle';
    rows = [];
    drawer.hidden = true;
    markThread(null);

    if (onThread()) expectMount('tally-button', `.${LINK_CLASS}`);
  }

  placeEntry();
};

void tallyReady().then((ready) => {
  if (!ready) return;
  sync();

  if (onThread()) expectMount('tally-button', `.${LINK_CLASS}`);
  let pending = 0;
  new MutationObserver(() => {
    if (pending) return;
    pending = requestAnimationFrame(() => { pending = 0; sync(); });
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener('keydown', (e) => {
    // SAFETY: keydown targets an element (the focused one, else body); on a non-HTML
    // one isContentEditable is merely undefined.
    const target = e.target as HTMLElement;

    if (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;

    if (e.code === 'KeyT' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && onThread()) {
      e.preventDefault();
      toggleDrawer();
    } else if (e.key === 'Escape' && host.isConnected && !drawer.hidden) {
      toggleDrawer(false);
    }
  });
});
