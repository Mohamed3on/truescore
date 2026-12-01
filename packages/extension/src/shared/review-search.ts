import { addCommas, el, isComputed, npsColor, npsStats, toneColor } from './utils';
import { llmSummarize, renderFreeFormAnswer, type RenderQuote } from './review-summary';
import type { SearchAsk } from './review-ask';
import { countStances, opinionsOf, opinionTone, parseOrQuery, type SearchReviews, type Stance } from '@truescore/gmaps-shared';
import { markPressed, opinionFilters, opinionNumbers, opinionsLabel, opinionsSlot, readStances, stanceMark } from './jev';

// Gmail-style ` OR ` (any case) splits a query into lowercased terms; a review
// matches if it contains ANY term. Shared by every panel's review search.
export const queryTerms = (query: string) => parseOrQuery(query).map((t) => t.toLowerCase());

// The net 5★-over-1★ share (nps) of the `rated` reviews among these ratings. An
// unrated review (Goodreads lets one skip the stars; it arrives as 0) is no
// evidence either way, so it stays out of the denominator.
export const ratingStats = (ratings: number[]) => {
  let five = 0, one = 0, rated = 0;

  for (const r of ratings) {
    if (r <= 0) continue;
    rated++;

    if (r === 5) five++;
    else if (r === 1) one++;
  }

  return { nps: rated ? npsStats(five, one, rated).nps : 0, rated };
};

// A site's review search as an Ask's Search (see shared/review-ask.ts): `find`
// returns every review matching any term, telling `onFound` how many so far;
// the model reads their texts and TrueScore — here the net share of the rated
// ones, resting on that many.
export const searchWith = <T,>(
  find: (terms: string[], onFound: (found: number) => void) => Promise<T[]>,
  toText: (r: T) => string,
  rating: (r: T) => number,
): SearchReviews => async (query, onFound) => {
  const matches = await find(queryTerms(query), onFound);
  const { nps, rated } = ratingStats(matches.map(rating));

  return { texts: matches.map(toText).filter(Boolean), scorePct: Math.round(nps), trustedReviews: rated };
};

// A site's remote search as the search box's `search`: one `searchTerm` per OR
// term, the union deduped by text (a review with none dropped) and, past one
// term, put back newest first. One term's count is the site's own, spanning
// every review; several terms' is all the union honestly holds. Queries are
// kept, so backspacing doesn't refire them.
export const orSearch = <T,>(
  searchTerm: (term: string) => Promise<{ reviews: T[]; total: number }>,
  { text, date }: { text: (r: T) => string; date: (r: T) => string },
) => {
  const cache = new Map<string, { matches: T[]; total: number }>();

  return async (terms: string[]) => {
    const key = terms.join(' OR ');
    let hit = cache.get(key);

    if (!hit) {
      const found = await Promise.all(terms.map(searchTerm));
      const seen = new Set<string>();

      const matches = found.flatMap((f) => f.reviews).filter((r) => {
        const t = text(r);

        if (!t || seen.has(t)) return false;
        seen.add(t);

        return true;
      });

      if (found.length > 1) matches.sort((a, b) => date(b).localeCompare(date(a)));
      hit = { matches, total: found.length === 1 ? found[0].total : matches.length };
      cache.set(key, hit);
    }

    return hit;
  };
};

// Run `query` in a search section's box as if typed, and bring it into view.
export const runSearch = (section: Element, query: string) => {
  const input = section.querySelector<HTMLInputElement>('.ars-search-input');

  if (!input) return;
  input.value = query;
  input.dispatchEvent(new Event('input'));
  input.scrollIntoView({ block: 'center', behavior: 'smooth' });
};

// Highlight every occurrence of ANY term. At each position take the
// earliest-starting match (longest on ties) so overlapping terms don't double-wrap.
const appendHighlighted = (parent: HTMLElement, text: string, terms: string[]) => {
  if (!terms.length) {
    parent.appendChild(document.createTextNode(text));

    return;
  }

  const lower = text.toLowerCase();
  let i = 0;

  while (i < text.length) {
    let best = -1, bestLen = 0;

    for (const t of terms) {
      const idx = lower.indexOf(t, i);

      if (idx >= 0 && (best < 0 || idx < best || (idx === best && t.length > bestLen))) { best = idx; bestLen = t.length; }
    }

    if (best < 0) {
      parent.appendChild(document.createTextNode(text.slice(i)));

      return;
    }

    if (best > i) parent.appendChild(document.createTextNode(text.slice(i, best)));
    parent.appendChild(el('mark', 'ars-search-hl', text.slice(best, best + bestLen)));
    i = best + bestLen;
  }
};

export interface SearchReviewFields { rating: number; title?: string; body?: string; meta?: string; reply?: { by?: string; text: string } }

// The most reviews a site's search downloads, newest first: every review for all
// but the most reviewed items.
export const SEARCH_MAX = 15000;

// A Search over reviews in hand: every one holding any term in its title, body
// or meta, lowercased. The search box filters this way when it has no remote
// `search`.
export const localSearch = <T,>(reviews: T[], fields: (r: T) => SearchReviewFields) => {
  const projected = reviews.map((r) => {
    const f = fields(r);

    return { r, h: [f.title, f.body, f.meta].filter(Boolean).join(' ').toLowerCase() };
  });

  return (terms: string[]) => projected.flatMap((p) => (terms.some((t) => p.h.includes(t)) ? [p.r] : []));
};

// An Ask's Searches over every review in hand, for an item whose Sample holds only
// the newest of them; a Search's row opens its query in `island`'s search box.
export const localSearchAsk = <T,>(
  reviews: Promise<T[]>,
  fields: (r: T) => SearchReviewFields,
  toText: (r: T) => string,
  island: Element,
): SearchAsk => {
  let find: ((terms: string[]) => T[]) | undefined;

  return {
    search: searchWith(async (terms) => (find ??= localSearch(await reviews, fields))(terms), toText, (r) => fields(r).rating),
    open: (query) => runSearch(island, query),
  };
};

const MAX_RENDERED_RESULTS = 50;

// How long a query must stand before its matches are read for what they say —
// a pause, not a keystroke, is worth reading.
const STANCE_SETTLE_MS = 700;
const SEARCH_DEBOUNCE_MS = 120;

// Remote searches cost a request per keystroke-burst, so they wait longer.
const REMOTE_DEBOUNCE_MS = 350;

export interface ReviewSearchOpts<T> {
  // The local corpus. Panels backed by a remote `search` pass `[]` and a `total`.
  reviews: T[];
  // Card/haystack projection of a review; searching matches against its
  // title + body + meta, lowercased.
  fields: (r: T) => SearchReviewFields;
  // Text sent to the LLM when summarizing the matched subset ('' = skip).
  toText: (r: T) => string;
  // A function when the prompt names the query ("what reviewers say about X").
  summaryPrompt: string | ((query: string) => string);
  exampleQuery: string;
  // Corpus size behind the "of N reviews" copy (default: reviews.length).
  total?: number;
  // Server-side search over the whole corpus, replacing the local filter. Its
  // `total` is the true match count when the site returns only a first page.
  search?: (terms: string[]) => Promise<{ matches: T[]; total?: number }>;
  // Mount your own summarize UI under the results instead of the built-in
  // one-shot pass — for panels that want the full widget (Ask, per-query cache).
  // Called with a fresh host on every settled search, and the matches' cards
  // for its receipts; the built-in button is hidden when this is set.
  mountSummarize?: (host: HTMLElement, query: string, texts: string[], renderQuote: RenderQuote) => void;
}

// The review-search section shared by panels that hold a full review corpus:
// an OR-term search box, a matched-count header with a %-positive chip for the
// subset, a "Summarize <query>" free-form LLM pass over the matches, and the
// highlighted result cards. Cmd/Ctrl+Shift+F jumps to the box. Returns the
// section for the caller to place in its island.
export const buildSearchSection = <T,>({
  reviews, fields, toText, summaryPrompt, exampleQuery,
  total, search, mountSummarize,
}: ReviewSearchOpts<T>) => {
  const promptFor = (query: string) => (isComputed(summaryPrompt) ? summaryPrompt(query) : summaryPrompt);
  const corpusSize = total ?? reviews.length;
  const findLocal = localSearch(reviews, fields);

  const section = el('div', 'ars-search-section');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'ars-search-input';
  input.placeholder = `Search ${addCommas(corpusSize)} reviews… (e.g. “${exampleQuery}”)`;
  input.setAttribute('aria-label', 'Search reviews');
  section.appendChild(input);

  const header = el('div', 'ars-search-header');
  header.style.display = 'none';
  const scoreChip = el('span', 'ars-search-score');
  const summary = el('span', 'ars-search-summary');
  // SAFETY: el('button') creates a <button>.
  const sumBtn = el('button', 'ars-summarize-btn ars-search-sum-btn', '✦ Summarize') as HTMLButtonElement;
  sumBtn.type = 'button';
  header.append(scoreChip, summary, sumBtn);
  section.appendChild(header);

  const sumPanel = el('div', 'ars-summary-panel ars-search-sum-panel');
  sumPanel.style.display = 'none';
  section.appendChild(sumPanel);

  const list = el('div', 'ars-search-list');
  list.style.display = 'none';
  section.appendChild(list);

  // Re-filled with a fresh widget on every settled search when the caller mounts
  // its own; empty otherwise.
  const sumHost = el('div', 'ars-search-summarize');

  if (mountSummarize) { sumBtn.style.display = 'none'; section.appendChild(sumHost); }

  const summaryCache = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let currentQuery = '';

  type Match = { r: T; f: SearchReviewFields };

  let lastMatches: Match[] = [];
  // What each listed match says about the query (by index), once read, and the
  // stance the list is filtered to — set by the header's counts, cleared by a
  // second press, by Esc, or by a new query.
  let stances: Stance[] | null = null;
  let filter: Stance | null = null;
  let listTerms: string[] = [];
  let listTotal = 0;

  const findMatches = async (terms: string[]): Promise<{ matches: Match[]; total: number }> => {
    if (!search) {
      const matches = findLocal(terms).map((r) => ({ r, f: fields(r) }));

      return { matches, total: matches.length };
    }

    const hit = await search(terms);
    const matches = hit.matches.map((r) => ({ r, f: fields(r) }));

    return { matches, total: hit.total ?? matches.length };
  };

  const hideSummary = () => {
    sumPanel.style.display = 'none';
    sumPanel.textContent = '';
    sumBtn.disabled = false;
    sumBtn.textContent = '✦ Summarize';
  };

  const renderCached = (query: string, text: string) => {
    sumPanel.style.display = 'block';
    renderFreeFormAnswer(sumPanel, text);
    sumBtn.disabled = false;
    sumBtn.textContent = `Re-summarize "${query}"`;
  };

  sumBtn.addEventListener('click', async () => {
    const query = currentQuery;

    if (!query) return;
    const texts = lastMatches.map((p) => toText(p.r)).filter(Boolean);

    if (!texts.length) {
      sumPanel.style.display = 'block';
      sumPanel.textContent = 'No review text to summarize';

      return;
    }

    sumBtn.disabled = true;
    sumBtn.textContent = '⏳ Summarizing…';
    sumPanel.style.display = 'block';
    sumPanel.textContent = 'Summarizing…';

    try {
      const text = await llmSummarize(texts, promptFor(query), null, (partial) => {
        if (currentQuery === query) renderFreeFormAnswer(sumPanel, partial);
      });

      summaryCache.set(query.toLowerCase(), text);

      if (currentQuery !== query) return;
      renderCached(query, text);
    } catch (e: any) {
      sumPanel.textContent = `Error: ${e.message || 'Summarization failed'}`;
      sumBtn.disabled = false;
      sumBtn.textContent = `Retry "${query}"`;
    }
  });

  const render = async () => {
    const raw = input.value.trim();
    const q = raw.toLowerCase();
    currentQuery = raw;

    if (!q) {
      header.style.display = 'none';
      list.style.display = 'none';
      sumHost.textContent = '';
      hideSummary();

      return;
    }

    sumHost.textContent = '';
    const terms = queryTerms(raw);

    header.style.display = '';
    list.style.display = '';

    if (search) {
      hideSummary();
      summary.textContent = `Searching ${addCommas(corpusSize)} reviews…`;
      scoreChip.style.display = 'none';
      sumBtn.disabled = true;
    }

    let found: { matches: Match[]; total: number };

    try { found = await findMatches(terms); }
    catch {
      if (currentQuery !== raw) return;
      summary.textContent = 'Search failed';
      list.textContent = '';

      return;
    }

    // A slower earlier query must not overwrite the results now on screen.
    if (currentQuery !== raw) return;
    const { matches, total: matchTotal } = found;
    lastMatches = matches;

    summary.textContent = '';
    const filters = el('span', 'ts-op-filters');
    summary.append(
      el('span', 'ars-search-count', addCommas(matchTotal)),
      document.createTextNode(` of ${addCommas(corpusSize)} reviews mention "${raw}" `),
      filters,
    );

    const { nps, rated } = ratingStats(matches.map(({ f }) => f.rating));

    const starShare = () => {
      if (!rated) return null;
      const pct = el('span', undefined, `${Math.round(nps)}%`);
      pct.style.color = npsColor(nps);

      return pct;
    };

    // What the matches say about the query, read once the query has stood a
    // moment: their share/net (and ▲/▼ filters) in the score's place, its space
    // held until then; the star share when Jev can't read them.
    stances = null;
    filter = null;

    const read = (async () => {
      await new Promise((go) => setTimeout(go, STANCE_SETTLE_MS));

      if (currentQuery !== raw || !matches.length) return null;
      const labels = await readStances(raw, matches.map(({ f }) => [f.title, f.body].filter(Boolean).join('. ')));

      if (!labels || currentQuery !== raw) return null;
      stances = labels;

      return opinionsOf(countStances(labels), matches.length);
    })();

    // The share takes the old %'s place, in its type, coloured by tone; the
    // counts behind it are the tooltip, and the ▲/▼ filters join the line beside.
    scoreChip.style.color = '';
    scoreChip.style.display = '';
    scoreChip.title = '';
    scoreChip.replaceChildren(opinionsSlot(read.then((o) => {
      if (!o) return null;
      scoreChip.title = o.title;
      scoreChip.setAttribute('aria-label', opinionsLabel(o));

      return opinionNumbers(o, { share: () => 'ts-op-share', color: (x) => toneColor(opinionTone(x)), sparse: 'dash' });
    }), starShare));
    void read.then((o) => {
      if (!o || currentQuery !== raw) return;
      // Each listed review marked with what it says, once read.
      renderList();

      if (o.sparse) return;
      filters.append(...opinionFilters(o, () => filter, setFilter));
      filters.classList.add('ts-op-in');
    });

    const cached = summaryCache.get(q);

    if (cached) renderCached(raw, cached);
    else hideSummary();

    if (matches.length) sumBtn.textContent = cached ? `Re-summarize "${raw}"` : `✦ Summarize "${raw}"`;
    // After the branch above: both renderCached and hideSummary re-enable the button.
    sumBtn.disabled = matches.length === 0;

    listTerms = terms;
    listTotal = matchTotal;
    renderList();

    if (mountSummarize) {
      const texts = matches.map((p) => toText(p.r)).filter(Boolean);

      if (texts.length) mountSummarize(sumHost, raw, texts, quoteCards(() => matches, (m) => toText(m.r), (m) => m.f));
    }
  };

  // The matches listed: every one, or those of the filtered stance.
  const renderList = () => {
    list.textContent = '';
    const marked = lastMatches.map((m, i) => ({ ...m, stance: stances?.[i] }));
    const picked = filter && stances ? marked.filter((m) => m.stance === filter) : marked;

    if (!picked.length) {
      list.appendChild(el('div', 'ars-search-empty', 'No matching reviews'));

      return;
    }

    const shown = picked.slice(0, MAX_RENDERED_RESULTS);

    for (const p of shown) list.appendChild(buildReviewCard(p.f, listTerms, p.stance));
    // listTotal, not picked.length: a remote search reports every hit but only
    // hands back its first page.
    const total = filter ? picked.length : listTotal;

    if (total > shown.length) {
      list.appendChild(el('div', 'ars-search-truncated',
        `Showing first ${shown.length} — refine the search to see more.`));
    }
  };

  // The list scrolls into view only when it's off screen.
  const setFilter = (stance: Stance | null) => {
    filter = stance;
    markPressed(header, stance);
    renderList();
    const top = list.getBoundingClientRect().top;

    if (top < 0 || top > window.innerHeight) list.scrollIntoView({ block: 'nearest' });
  };

  input.addEventListener('input', () => {
    if (timer != null) clearTimeout(timer);
    timer = setTimeout(() => void render(), search ? REMOTE_DEBOUNCE_MS : SEARCH_DEBOUNCE_MS);
  });

  // Self-removing so SPA re-injections (which rebuild the section) don't stack
  // dead listeners on document.
  const onSearchKey = (e: KeyboardEvent) => {
    if (!input.isConnected) {
      document.removeEventListener('keydown', onSearchKey, true);

      return;
    }

    // Esc clears a pressed filter — and goes no further, so the host page doesn't
    // also take it (dm.de clears the field). Only from within the section.
    if (e.key === 'Escape' && filter && (section.contains(document.activeElement) || document.activeElement === document.body)) {
      e.stopPropagation();
      setFilter(null);

      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      e.stopPropagation();
      input.scrollIntoView({ block: 'center', behavior: 'smooth' });
      input.focus();
      input.select();
    }
  };

  document.addEventListener('keydown', onSearchKey, true);

  return section;
};

// One review card in a `.ars-search-list`: stars + meta header, then the
// highlighted title and body, and the host's reply under it.
export const buildReviewCard = (r: SearchReviewFields, terms: string[], stance?: Stance) => {
  const card = el('div', 'ars-search-review');
  const head = el('div', 'ars-search-review-head');
  const rating = Math.max(0, Math.min(5, Math.round(r.rating || 0)));
  head.appendChild(el('span', 'ars-search-stars', '★'.repeat(rating) + '☆'.repeat(5 - rating)));
  head.append(...stanceMark(stance));

  if (r.meta) head.appendChild(el('span', 'ars-search-meta', r.meta));
  card.appendChild(head);

  if (r.title) {
    const title = el('div', 'ars-search-title');
    appendHighlighted(title, r.title, terms);
    card.appendChild(title);
  }

  if (r.body) {
    const body = el('div', 'ars-search-body');
    appendHighlighted(body, r.body, terms);
    card.appendChild(body);
  }

  if (r.reply) {
    const reply = el('div', 'ars-search-reply');
    reply.append(el('span', 'ars-search-reply-by', `${r.reply.by ? `${r.reply.by} replied` : 'Host replied'}: `), r.reply.text);
    card.appendChild(reply);
  }

  return card;
};

// A summary point's receipts as review cards: each quote is a text the model
// read (`toText`), found among `reviews` by that text. They're asked for at the
// first receipt opened, so a summary shown from the cache fetches nothing till then.
// `date` (ISO) lets a receipt show its cards newest first (receiptButton).
export const quoteCards = <T,>(reviews: () => T[] | Promise<T[]>, toText: (r: T) => string, fields: (r: T) => SearchReviewFields | Promise<SearchReviewFields>, date?: (r: T) => string | undefined): RenderQuote => {
  let byText: Promise<Map<string, T>> | undefined;

  return async (text) => {
    byText ??= Promise.resolve().then(reviews).then((rs) => new Map(rs.map((r) => [toText(r), r])));
    const r = await byText.then((m) => m.get(text), () => (byText = undefined));

    if (!r) return null;
    const card = buildReviewCard(await fields(r), []);
    const when = date?.(r);

    if (when) card.dataset.date = when;

    return card;
  };
};
