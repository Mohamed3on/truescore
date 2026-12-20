// Shared bits between truescore-web (Hetzner-hosted SPA) and the TrueScore
// browser extension. Anything that depends only on Google Maps' RPC schema
// or scoring math lives here so a Google-side change is fixed in one place.
//
// Storage, HTTP transport, DOM, and server routing stay in their respective
// packages — those diverge enough that abstraction would obscure more than
// it shares.

import { STANCE_MARKS, type Stance } from './stance';
import { isQuoteText, type Quote } from './wire';
import type { JSONValue } from 'ai';

export type Review = {
  reviewId: string;
  stars: number;
  reviewerReviewCount: number;
  timestamp: number | null;
  text: string;
  // Exact words Google flagged as matching the active search/highlight, sliced
  // from `text`. Absent when none (incl. a shown translation, which carries no
  // offsets — see matchTermsFromEntry). Used only to highlight matches in the UI.
  matchTerms?: string[];
};

export type SortKey = 'relevant' | 'newest';

export type Histogram = number[]; // [5★, 4★, 3★, 2★, 1★]

export type Locale = { hl?: string; gl?: string };

// `ratio` is the unrounded net polarity (−1..1) that `scorePct` rounds — what
// displayScore penalises. Absent on stats built before it existed.
export type SortStats = { totalReviews: number; trustedReviews: number; scorePct: number; ratio?: number };

export type ChipMeta = { token: string; label: string; count: number };

export const PAGE_SIZE = 20;
export const TRUSTED_MIN_REVIEWS = 3;

export const isTrusted = (reviewerReviewCount: number) => reviewerReviewCount >= TRUSTED_MIN_REVIEWS;

// What a listed review's card says beside its stars: its stance on the subject
// (STANCE_MARKS), or, when its author isn't trusted, why it has none (no score
// counts it, so Jev never reads it), in Google's own "· N reviews" style. Null
// when it simply wasn't read; `authorReviews` is absent where trust doesn't apply.
export const reviewMark = (stance: Stance | undefined, authorReviews?: number, subject = 'it'): { cls: string; text: string; label: string } | null => {
  if (authorReviews != null && !isTrusted(authorReviews)) {
    const n = `${authorReviews} review${authorReviews === 1 ? '' : 's'}`;

    return { cls: 'untrusted', text: `untrusted · ${n}`, label: `Not counted or read: its author has ${n}, and TrueScore trusts authors with ${TRUSTED_MIN_REVIEWS}+` };
  }

  return stance ? { cls: stance, text: STANCE_MARKS[stance].text, label: STANCE_MARKS[stance].label(subject) } : null;
};

export const starScore = (stars: number): number => (stars === 5 ? 1 : stars === 1 ? -1 : 0);

// Fold removed reviews into the score by treating them as 1★ reviews the place
// should have had to carry. Input and output are the app's native -1..1
// net-polarity scale.
//
// Weighed as a RATE against the place's own review count, not as a raw count
// against our trusted sample. The sample is however many reviews pagination
// happened to collect before the score stabilised, so counting removals against
// it made the penalty depend on scrape depth: the same place at t=45 scored 55%
// and at t=90 scored 72%, purely from where we stopped. Dividing by the
// population instead cancels the sample size out entirely — the trusted count
// disappears from the algebra — and says the honest thing: 11 removals out of 88
// reviews is damning, 11 out of 1102 is noise.
export const scoreWithRemovalPenalty = (scorePct: number, removedCount: number, totalReviews: number): number => {
  if (removedCount <= 0 || totalReviews <= 0) return scorePct;
  const rate = removedCount / totalReviews;

  return Math.max(-1, Math.min(1, (scorePct - rate) / (1 + rate)));
};

// Each entry is prefixed with `[YYYY-MM-DD] ` (or `[undated]` when Google's
// payload didn't carry a timestamp) so a model reading the block knows when
// each review was posted and can weight recent ones. Google review
// timestamps come in microseconds; values past ~1e14 get normalized to ms.
export const textReviewsFor = (reviews: Review[]): string[] =>
  reviews
    .flatMap((r) => {
      if (r.text.length <= 1) return [];
      const t = r.timestamp;

      if (t == null) return [`[undated] ${r.text}`];
      const ms = t > 1e14 ? t / 1000 : t;
      const date = new Date(ms).toISOString().slice(0, 10);

      return [`[${date}] ${r.text}`];
    })
    .sort((a, b) => b.length - a.length);

// A receipt's reviews newest first, as the panels list them (sortedDisplayReviews):
// each quote the review it carries, else the one in `reviews` with its text — a
// quote is the text the model read, less the date textReviewsFor put before it.
// Texts none of them holds go last.
export const receiptReviews = (quotes: Quote[], reviews: Review[] = []): Quote[] => {
  const byText = new Map(reviews.map((r) => [r.text, r]));
  const ts = (q: Quote) => (isQuoteText(q) ? 0 : q.timestamp ?? 0);

  return quotes.map((q) => (isQuoteText(q) ? byText.get(q) ?? q : q)).sort((a, b) => ts(b) - ts(a));
};

// Reviews for the label-search and highlight panels: drop ones too short to be
// worth a card, newest first. Web and extension render the cards differently
// but agree on which reviews to show and in what order.
export const sortedDisplayReviews = (reviews: Review[]): Review[] =>
  reviews
    .filter((r) => r.text.length >= 10)
    .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));

// '★'×n + '☆'×(5−n) — a review's stars.
export const starString = (stars: number): string =>
  '★'.repeat(stars) + '☆'.repeat(Math.max(0, 5 - stars));

// The Summary's 1–5 value-for-money rating as a point on an Overpriced →
// Bargain rail: the word that carries the verdict, its tone, and where the dot
// sits along the rail (0–1). Shared so web and extension read the scale alike.
const VALUE_WORDS = ['Overpriced', 'Pricey', 'Fair value', 'Good value', 'Bargain'];

export type ValueScale = { label: string; tone: 'neg' | 'mid' | 'pos'; position: number };

export const valueForMoneyScale = (rating: number): ValueScale => {
  const v = Math.max(1, Math.min(5, Math.round(rating)));

  return { label: VALUE_WORDS[v - 1]!, tone: v < 3 ? 'neg' : v > 3 ? 'pos' : 'mid', position: (v - 1) / 4 };
};

// A chip reads as positive when its score is at or above the place's overall
// score — the binary green/red the topic chips and the scored standouts/
// alternatives both grade on, paired with sortChipsByImpact's ordering. Shared
// because web and extension each re-derived it; callers map 'pos'/'neg' to their
// own class ('pos'/'neg') or colour (#4ADE80/#F87171).
export const chipPolarity = (scorePct: number, overallPct: number): 'pos' | 'neg' =>
  scorePct >= overallPct ? 'pos' : 'neg';

// Order topic chips for display: those scoring at-or-above the place's overall
// score first, then by impact = (pct/100)·|pct/100|·count — polarity-signed,
// weighted by how many reviews back the chip. Returns a new array. Shared
// because web and extension reverse-engineered the identical ordering.
export type ChipLike = { score?: { scorePct: number } | null; count: number };

export const sortChipsByImpact = <T extends ChipLike>(chips: T[], overallPct: number): T[] => {
  const impact = (c: T) => {
    const r = (c.score?.scorePct ?? 0) / 100;

    return r * Math.abs(r) * c.count;
  };

  const above = (c: T) => chipPolarity(c.score?.scorePct ?? 0, overallPct) === 'pos';

  return [...chips].sort((a, b) => (Number(above(b)) - Number(above(a))) || (impact(b) - impact(a)));
};

// The standouts / better-alternatives selection: keep the items whose auto-search
// scored at least SCORED_CHIP_MIN_REVIEWS mentions, most-mentioned first. The gate
// and the sort key are the policy the web and extension chip panels each reverse-
// engineered; each renders its own DOM and its own still-loading placeholders.
export const SCORED_CHIP_MIN_REVIEWS = 2;

export const selectScoredChips = <T>(
  items: T[],
  statsOf: (item: T) => { totalReviews: number } | null | undefined
): T[] =>
  items
    .flatMap((item) => {
      const n = statsOf(item)?.totalReviews ?? 0;

      return n >= SCORED_CHIP_MIN_REVIEWS ? [{ item, n }] : [];
    })
    .sort((a, b) => b.n - a.n)
    .map((x) => x.item);

// Union review lists into one set, deduped by reviewId (last write wins) — the
// fold that pairs with the collection loop: relevant∪newest, or an OR-search
// fan-out, collapsed to a single deduped list.
export const mergeByReviewId = (...lists: Review[][]): Review[] => {
  const m = new Map<string, Review>();

  for (const list of lists) for (const r of list) m.set(r.reviewId, r);

  return [...m.values()];
};

// Split a review-search query on the Gmail-style ` OR ` operator (any case)
// into distinct non-empty terms: "breakfast OR parking" → ["breakfast",
// "parking"], a plain query → one term, "" → []. Server-side searches (Google
// RPC) run one upstream search per term and merge; client-side searches match
// ANY term. Never capped — a dropped term is a silently wrong result; the upstream
// load is bounded by pacing instead (collectSearchTerms).
export const parseOrQuery = (query: string): string[] =>
  query
    .split(/\s+OR\s+/i)
    .map((t) => t.trim())
    .filter(Boolean);

// Strip combining diacritics so accented spellings fold to ASCII: "açaí" →
// "acai", "jalapeño" → "jalapeno". NFD separates each base letter from its
// accent; we drop the accent marks (U+0300–U+036F).
export const stripAccents = (s: string): string =>
  s.normalize('NFD').replace(/\p{Diacritic}/gu, '');

// A keyword's spellings, broadened for recall: the accent-folded one ("açaí" →
// "acai") and hyphens↔spaces ("europa-park" → "europa park"). Google ranks
// "europa-park", "europa park" and the quoted phrase differently and returns
// different counts, so we search the spellings and union the hits rather than
// betting on one. A plain single word is just itself. At most six: two bases,
// each with at most one hyphen and one space swap. `fold` off keeps the
// accents: an Ask's model writes every spelling it wants, and a folded short
// word lands on another one ("hoț", thief, → "hot").
export const spellingVariants = (term: string, fold = true): string[] => {
  const variants = new Set<string>();

  for (const base of fold ? [term, stripAccents(term)] : [term]) {
    variants.add(base);

    if (base.includes('-')) variants.add(base.replace(/-/g, ' '));

    if (/\s/.test(base)) variants.add(base.replace(/\s+/g, '-'));
  }

  return [...variants];
};

// Upstream search terms for a query: split on OR, expand each term to its
// spellings, dedupe. The cap is on the terms the user typed (parseOrQuery), not
// the spellings — capping after the expansion let one spelling-heavy term crowd
// the later ones out. And spellings never go back through parseOrQuery: the
// space swap of "hit-or-miss" would split on its own "or". Both the extension
// and the server feed this to collectSearchTerms, so a typed query gets the same
// spelling-variant recall as a chip's auto-search.
export const expandSearchTerms = (query: string, fold = true): string[] =>
  [...new Set(parseOrQuery(query).flatMap((t) => spellingVariants(t, fold)))];

// Google retired GET /maps/rpc/listugcposts — it now returns [null,…,1] for
// everyone, Maps' own page included. Reviews come only from the batchexecute
// RPC (rpcid qv9Egd → /MapsUgcPostService.ListUgcPosts), which requires a
// botguard-signed `x-maps-bgkey` minted by Google's page JS. The extension lifts creds
// off a request Google's own UI made (capture bridge) and replays them; the web mints
// its own session. Until 2026-09-29 one token replayed across sorts, pages and
// places; now each is bound to its own request, so every replay is signed by Maps'
// own BotGuard VM (./botguard) and the rest of the set carries the session.
// `authuser`: which signed-in account Maps' own request ran as. The token and `at`
// belong to that account, so a replay without it runs as account 0 and gets a 400.
export type MapsCreds = { bgkey: string; bgbind: string; sessionId: string; at: string; hl?: string; authuser?: string };

export type MapsReq = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } };

// The place a Maps URL is on: its last !3m…!1s data id.
export const featureIdFromPlaceUrl = (url: string): string | null => {
  const id = [...url.matchAll(/!3m\d+!1s(0x[a-f0-9]+(?:%3A|:)0x[a-f0-9]+)/gi)].pop()?.[1];

  return id ? decodeURIComponent(id) : null;
};

// Lift the session-bound creds off a captured review batchexecute (the only request
// carrying x-maps-bgkey). sessionId is the 81-tagged token in the bgbind or the f.req
// body — ["<sid>",null,null,null,null,null,81]; `at` is a url-encoded body param.
// In the body the inner request is JSON nested inside JSON, so its quotes arrive
// escaped (["<sid>" reads as [\"<sid>\") — the optional backslashes match both that
// and the bare bgbind form, which Google has stopped sending on the review RPC.
// One home for this RPC-schema-coupled extraction: the extension capture and the
// server minter both call it, so a Google-side change is fixed in one place.
const SESSION_ID_RE = /\[\\?"([A-Za-z0-9_-]{16,}?)\\?",null,null,null,null,null,81\]/;

export const credsFromBatchExecute = (bgkey: string, bgbind: string, body: string): Omit<MapsCreds, 'hl'> => {
  let decoded = body;

  try { decoded = decodeURIComponent(body); } catch { /* body already raw */ }

  const sessionId = (bgbind.match(SESSION_ID_RE) || decoded.match(SESSION_ID_RE) || [])[1] || '';
  const atRaw = (body.match(/(?:^|&)at=([^&]+)/) || [])[1];

  return { bgkey, bgbind, sessionId, at: atRaw ? decodeURIComponent(atRaw) : '' };
};

let batchReqId = 1000;

// The inner ListUgcPosts request array. A free-text query sits in slot 2 and a
// highlight token in slot 4 (both optional); the trailing [2]/[1] picks
// newest/relevant. Page size + cursor sit in slot 1; sessionId pairs with the
// captured bgkey/bgbind.
const innerListReq = (featureId: string, sort: SortKey, token: string | null, query: string | null, cursor: string, sessionId: string): string =>
  JSON.stringify([
    [[featureId], null, query || null, null, token ? [[token]] : null, [null, null, null, [[1], [3]]]],
    [PAGE_SIZE, cursor],
    null, null,
    [sessionId, null, null, null, null, null, 81],
    null, null,
    [null, 1, 1, null, 1, null, 1, null, null, null, null, [1, 1, null, [[1]]]],
    null, null,
    [3, 1, null, null, null, [2]],
    null,
    [sort === 'newest' ? 2 : 1],
  ]);

const batchExecuteReq = (featureId: string, sort: SortKey, token: string | null, query: string | null, cursor: string, creds: MapsCreds): MapsReq => {
  const fReq = JSON.stringify([[['/MapsUgcPostService.ListUgcPosts', innerListReq(featureId, sort, token, query, cursor, creds.sessionId), null, 'generic']]]);

  return {
    url: `https://www.google.com/maps/_/MapsWizUi/data/batchexecute?rpcids=qv9Egd&hl=${creds.hl || 'en'}${creds.authuser ? `&authuser=${encodeURIComponent(creds.authuser)}` : ''}&_reqid=${(batchReqId += 100)}&rt=c`,
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'x-maps-bgkey': creds.bgkey,
        'x-maps-bgbind': creds.bgbind,
        'x-maps-diversion-context-bin': 'CAE=',
        'x-same-domain': '1',
      },
      body: `f.req=${encodeURIComponent(fReq)}&at=${encodeURIComponent(creds.at)}&`,
    },
  };
};

export const buildListReq = (featureId: string, sort: SortKey, creds: MapsCreds, cursor = ''): MapsReq =>
  batchExecuteReq(featureId, sort, null, null, cursor, creds);

// Highlight-token queries use the newest order within the filtered set.
export const buildTokenReq = (featureId: string, token: string, creds: MapsCreds, cursor = ''): MapsReq =>
  batchExecuteReq(featureId, 'newest', token, null, cursor, creds);

// Free-text review search: query in slot 2, relevant ordering (matches Maps'
// own review-search box). Was a per-package pb; the batchexecute shape is
// identical to sort/token now, so both packages share this.
export const buildSearchReq = (featureId: string, query: string, creds: MapsCreds, cursor = ''): MapsReq =>
  batchExecuteReq(featureId, 'relevant', null, query, cursor, creds);

// Readers for the string and number leaves of Google's payloads: a slot holding
// anything else, or missing, reads as absent.
const isText = (v: JSONValue | undefined): v is string => typeof v === 'string';
const isNumber = (v: JSONValue | undefined): v is number => typeof v === 'number';
const asString = (v: JSONValue | undefined): string | undefined => (isText(v) ? v : undefined);
const asNumber = (v: JSONValue | undefined): number | undefined => (isNumber(v) ? v : undefined);

// Review text lives at r[2][15]: an array of [text, mentions, range] tuples.
// [0] is the original-language text; [1] (if present) is the translation in the
// requested locale (`hl=en` → English). Prefer the translation when both exist.
type TextEntry = [text: string, ...rest: unknown[]];

const hasText = (entry: any): entry is TextEntry => !!asString(entry?.[0]);

// The tuple we actually display — and whose [1] match offsets therefore line up
// with the shown text. Google fills offsets only on the original, so a shown
// translation carries none and highlighting falls back to the query term.
const pickTextEntry = (r: any): TextEntry | null => {
  const arr = r?.[2]?.[15];

  if (!Array.isArray(arr) || arr.length === 0) return null;

  if (arr.length > 1 && hasText(arr[1])) return arr[1];

  return hasText(arr[0]) ? arr[0] : null;
};

// Exact matched words, sliced from the displayed text using the offsets in
// entry[1]: [start, end] for a label search, [start, end, null, [[[token]]]] for
// a highlight chip — both read via [0]/[1]. Empty when the entry has no offsets.
const matchTermsFromEntry = (entry: TextEntry | null): string[] => {
  const spans = entry?.[1];

  if (!entry || !Array.isArray(spans)) return [];
  const text = entry[0];
  const out: string[] = [];

  for (const m of spans) {
    const s = asNumber(m?.[0]);
    const e = asNumber(m?.[1]);

    if (s !== undefined && e !== undefined && e > s) {
      const w = text.slice(s, e).trim();

      if (w) out.push(w);
    }
  }

  return out;
};

// Unwrap a batchexecute reviews response to its parsed inner payload — the
// [null, cursor, [[wrappers]], …] array. The transport double-wraps it:
// )]}'\n\n<len>\n[["wrb.fr","/MapsUgcPost…","<escaped JSON string>",…],…], a
// length-prefixed envelope whose wrb.fr frame carries the real payload as an
// escaped JSON string (the same shape the legacy endpoint returned). Returns
// null when nothing parses. One copy of the unwrap, shared by the review parser
// and the stale-session detector below.
const computeUnwrap = (text: string): any[] | null => {
  let inner = text;

  if (text.includes('"wrb.fr"')) {
    const m = text.match(/"\/MapsUgcPostService\.ListUgcPosts","((?:\\.|[^"\\])*)"/);

    if (!m) return null;

    try { inner = JSON.parse(`"${m[1]}"`); } catch { return null; }
  }

  try { return JSON.parse(inner.replace(/^\)\]\}'\s*/, '')); } catch { return null; }
};

// Memoized so a body isn't unwrapped + JSON-parsed twice: the web transport
// sniffs each page for staleness (isStaleReviewsResponse) and collectPaged then
// parses the SAME string for reviews. The two calls share the exact string, so
// the lookup is a reference hit; bounded to a few entries so it retains nothing.
const unwrapCache: { raw: string; data: any[] | null }[] = [];

const unwrapBatchPayload = (text: string): any[] | null => {
  for (const e of unwrapCache) if (e.raw === text) return e.data;
  const data = computeUnwrap(text);
  unwrapCache.push({ raw: text, data });

  if (unwrapCache.length > 4) unwrapCache.shift();

  return data;
};

export type ReviewsPage = { reviews: Review[]; nextCursor: string | null };

export const parseReviewsResponse = (text: string): ReviewsPage => {
  const data = unwrapBatchPayload(text);
  const arr = data?.[2];

  if (!data || !Array.isArray(arr) || !arr.length) return { reviews: [], nextCursor: null };
  const reviews: Review[] = [];

  for (const wrapper of arr) {
    if (!wrapper?.[0]) continue;
    const r = wrapper[0];
    const reviewId = r[0];
    const stars = r[2]?.[0]?.[0];
    const reviewerReviewCount = r[1]?.[4]?.[5]?.[5] || 1;
    const timestamp = r[1]?.[2] ?? null;
    const entry = pickTextEntry(r);
    const text = entry?.[0] ?? '';
    const matchTerms = matchTermsFromEntry(entry);

    if (!reviewId || !stars) continue;
    const review: Review = { reviewId, stars, reviewerReviewCount, timestamp, text };

    if (matchTerms.length) review.matchTerms = matchTerms;
    reviews.push(review);
  }

  return { reviews, nextCursor: data[1] || null };
};

// A valid reviews response always carries a review container at data[2] (an
// array, possibly empty). The [null,…,true] shape Google returns for an expired
// or rejected session has none — so this tells a stale session apart from a
// place that genuinely has zero matching reviews, letting a caller log + reseed
// instead of silently serving "0 reviews". Malformed/other-RPC bodies aren't
// stale (they didn't parse to a payload at all), so they report false.
export const isStaleReviewsResponse = (text: string): boolean => {
  const data = unwrapBatchPayload(text);

  return data !== null && !Array.isArray(data[2]);
};

// Compile a case-insensitive matcher for `terms` — deduped, trimmed, dropping
// any under 2 chars, longest first so a phrase wins over its own words. Returns
// null when nothing is left to match. Pure string logic shared by both UIs;
// each owns how it applies the regex to its own DOM.
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const compileMatchRegex = (terms: string[]): RegExp | null => {
  const uniq = [...new Set(terms.flatMap((t) => {
    const term = t.trim().toLowerCase();

    return term.length >= 2 ? [term] : [];
  }))];

  if (!uniq.length) return null;
  uniq.sort((a, b) => b.length - a.length);

  return new RegExp(uniq.map(escapeRegExp).join('|'), 'gi');
};

export const statsForReviews = (reviews: Review[]): SortStats => {
  let trusted = 0, score = 0;

  for (const r of reviews) {
    if (!isTrusted(r.reviewerReviewCount)) continue;
    trusted++;
    score += starScore(r.stars);
  }

  const ratio = trusted ? score / trusted : 0;

  return {
    totalReviews: reviews.length,
    trustedReviews: trusted,
    scorePct: Math.round(ratio * 100),
    ratio,
  };
};

export const scorePct = (reviews: Review[]): number => statsForReviews(reviews).scorePct;

// Preview JSON readers — shape comes from /maps/preview/place RPC.
export const chipsFromPreview = (data: any): ChipMeta[] => {
  const chips = data?.[6]?.[153]?.[0];

  if (!Array.isArray(chips)) return [];
  const out: ChipMeta[] = [];
  const seen = new Set<string>();

  for (const c of chips) {
    const token = asString(c?.[0]?.[0]);
    const label = asString(c?.[1]);
    const count = c?.[3]?.[4] ?? 0;

    if (token === undefined || label === undefined) continue;
    const key = label.toLowerCase();

    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ token, label, count });
  }

  return out;
};

export const histogramFromPreview = (data: any): Histogram | null => {
  const counts = data?.[6]?.[175]?.[3];

  if (!Array.isArray(counts) || counts.length !== 5) return null;

  return [counts[4], counts[3], counts[2], counts[1], counts[0]];
};

// One opening slot, [open, close] in fractional hours (11:30 → 11.5). A close at
// or before its open runs past midnight into the next day.
export type HoursSlot = [open: number, close: number];

// `slots` is every slot of the day — Google splits lunch/dinner days in two.
// `openHour`/`closeHour` are only what metas cached before `slots` carry: the
// first slot, in whole hours.
export type DayHours = { day: string; label: string; slots?: HoursSlot[]; openHour?: number; closeHour?: number };

// Google's own admission that reviews for this place were taken down after
// legal complaints (Germany's defamation-takedown regime is the common case).
// Takedowns are asked for by the business and are all but always negative, so
// every sort we page is already a filtered set — the score is computed on what
// survived. Nothing in the review data hints at it; only this notice does.
export type RemovedReviews = {
  // Google's short line, e.g. "21 to 50 reviews removed due to defamation complaints."
  text: string;
  // The fuller sentence — adds the window ("in the past year") and the legal basis.
  detail?: string;
  // Bounds of the range Google quotes; equal when it quotes a single number.
  min?: number;
  max?: number;
  // Google's support article on the removal programme.
  url?: string;
};

export type PlaceMeta = {
  canonicalName?: string;
  address?: string;
  locality?: string;
  lat?: number;
  lng?: number;
  googleRating?: number;
  googleReviewCount?: number;
  priceRange?: string;
  category?: string;
  photoUrl?: string;
  timezone?: string;
  hoursWeek?: DayHours[];
  removedReviews?: RemovedReviews;
};

const decodeCategory = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const s = raw.replace(/^SearchResult\.TYPE_/, '').toLowerCase().replace(/_/g, ' ').trim();

  return s ? s.charAt(0).toUpperCase() + s.slice(1) : undefined;
};

// Find the first lh3 photo URL anywhere inside a photos block. The exact path
// drifts between place types; deep-search is more robust than fixed indices.
const findPhotoUrl = (v: any, depth = 0): string | undefined => {
  if (depth > 8 || v == null) return undefined;
  const url = asString(v);

  if (url?.startsWith('https://lh3.googleusercontent.com/')) return url;

  if (Array.isArray(v)) {
    for (const c of v) {
      const r = findPhotoUrl(c, depth + 1);

      if (r) return r;
    }
  }

  return undefined;
};

const resizePhoto = (url: string, w: number, h: number): string =>
  url.replace(/=w\d+-h\d+(-k)?(-no)?$/, '') + `=w${w}-h${h}-k-no`;

// A slot's time is [hour, minute?] — the minute is dropped when it's zero.
const slotHour = (t: any): number | undefined => {
  const h = asNumber(t?.[0]);

  return h == null ? undefined : h + (asNumber(t?.[1]) ?? 0) / 60;
};

// Each day is [name, …, [[label, [[openH, openM?], [closeH, closeM?]]], …]] —
// one [label, times] per slot.
const parseHoursDay = (entry: any): DayHours | null => {
  const day = asString(entry?.[0]);

  if (!day) return null;
  const raw: any[] = Array.isArray(entry?.[3]) ? entry[3] : [];

  if (!raw[0]) return { day, label: 'Closed' };

  const slots = raw.flatMap((s): HoursSlot[] => {
    const open = slotHour(s?.[1]?.[0]);
    const close = slotHour(s?.[1]?.[1]);

    return open != null && close != null ? [[open, close]] : [];
  });

  const labels = raw.flatMap((s) => {
    const label = asString(s?.[0]);

    return label ? [label] : [];
  });

  const hours: DayHours = { day, label: labels.join(', ') || '—' };

  if (slots.length) hours.slots = slots;

  return hours;
};

// Place-level notices hang off [6][241][0], each shaped
// [kind, [detail, title, [[url], linkLabel], short, …], …]. Kind 1 is the
// unrelated "posting is turned off"; kind 3 is the review-removal notice — the
// one that makes a score suspect. The count exists only as prose, and the notice
// is localised, so read the numerals out of it (see countsIn). Read them from
// the SHORT line: it is only ever the range, where the detail line may add a
// window whose own digits would win ("in the past year" → "in 12 Monaten").
// Google spells small counts out ("Six to ten reviews removed") and switches to
// digits above ten ("21 to 50"), so a digits-only read silently loses every
// small bucket — and with it the penalty that keys off `min`. Words are English
// only: the notice is localised, and a locale we can't read just yields no
// range, leaving Google's own sentence to speak for itself.
const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40,
  fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
} satisfies Record<string, number>;

const isNumberWord = (tok: string): tok is keyof typeof NUMBER_WORDS => tok in NUMBER_WORDS;

const countsIn = (text: string): number[] => {
  const out: number[] = [];

  for (const tok of text.toLowerCase().match(/\d+|[a-z]+/g) ?? []) {
    if (tok[0]! >= '0' && tok[0]! <= '9') out.push(Number(tok));
    else if (isNumberWord(tok)) out.push(NUMBER_WORDS[tok]);
  }

  return out;
};

const REMOVAL_NOTICE_KIND = 3;

export const removedReviewsFromPreview = (data: any): RemovedReviews | undefined => {
  const notices = data?.[6]?.[241]?.[0];

  if (!Array.isArray(notices)) return undefined;

  for (const n of notices) {
    if (n?.[0] !== REMOVAL_NOTICE_KIND) continue;
    const body = n[1];
    const detail = asString(body?.[0]);
    const text = asString(body?.[3]) ?? detail;

    if (!text) continue;
    const nums = countsIn(text);
    const url = asString(body?.[2]?.[0]?.[0]);

    const removed: RemovedReviews = { text };

    if (detail && detail !== text) removed.detail = detail;

    if (nums.length) {
      removed.min = Math.min(...nums);
      removed.max = Math.max(...nums);
    }

    if (url) removed.url = url;

    return removed;
  }

  return undefined;
};

// Google discloses a bucket ("21 to 50"), never an exact count, so a penalty has
// to commit to one number. Take the midpoint: the floor is the more cautious
// read, but scoreWithRemovalPenalty now dilutes removals across the place's
// whole review count, and the two conservatisms stacked leave nothing of the
// penalty at all. An open-ended bucket parses to min === max and falls out as
// itself. 0 when Google quoted no numerals we could read, so a half-understood
// notice invents no penalty.
export const removedCountEstimate = (removed: RemovedReviews | null | undefined): number =>
  removed?.min == null ? 0 : Math.round((removed.min + (removed.max ?? removed.min)) / 2);

export const metaFromPreview = (data: any): PlaceMeta => {
  const six = data?.[6];

  if (!six) return {};
  const ratingBlock = six[4];
  const photo = findPhotoUrl(six[51]) ?? findPhotoUrl(six[37]);
  const hoursRaw = six[203]?.[0];

  const hoursWeek = Array.isArray(hoursRaw)
    ? hoursRaw.map(parseHoursDay).filter((d): d is DayHours => d !== null)
    : undefined;

  return {
    canonicalName: asString(six[11]),
    address: asString(six[39]),
    locality: asString(six[166]),
    lat: asNumber(six[9]?.[2]),
    lng: asNumber(six[9]?.[3]),
    googleRating: asNumber(ratingBlock?.[7]),
    googleReviewCount: asNumber(ratingBlock?.[8]),
    priceRange: asString(ratingBlock?.[2]),
    category: decodeCategory(asString(six[88]?.[1])),
    photoUrl: photo ? resizePhoto(photo, 800, 320) : undefined,
    timezone: asString(six[30]),
    hoursWeek: hoursWeek?.length ? hoursWeek : undefined,
    removedReviews: removedReviewsFromPreview(data),
  };
};

export const histogramTotal = (h: Histogram): number => h.reduce((a, b) => a + b, 0);

export const overallPctFromHistogram = (h: Histogram): number => {
  const total = histogramTotal(h);

  if (!total) return 0;

  return Math.round((((h[0] ?? 0) - (h[4] ?? 0)) / total) * 100);
};

// The TrueScore, on every site: net · |net| / total, where net is loved minus
// hated. Sign tracks net polarity; magnitude scales with both the gap and how
// decisively reviewers chose. Never write it as `net * (net / total)` — that
// squares the sign away and hands a hated item a big positive score. Rounded on
// the magnitude so an item and its mirror image score exact opposites.
export const netScore = (net: number, total: number): number => {
  if (!(total > 0)) return 0;
  const magnitude = Math.round((net * net) / total);

  return net < 0 && magnitude ? -magnitude : magnitude;
};

// (5★ − 1★) · |5★ − 1★| / total — the integer "score" shown next to the place name.
export const overallScoreFromHistogram = (h: Histogram): number =>
  netScore((h[0] ?? 0) - (h[4] ?? 0), histogramTotal(h));

// The Score as it should be shown: the raw net polarity damped by the place's
// removal rate. The penalty maths is one function, but its *inputs* used not to
// be — each renderer picked its own `placeTotal`, so the same Place read 72 on
// the web home tile, 55 in the detail header and something else again in the
// extension panel. The precedence lives here, beside the maths it feeds.
//
// Google's own histogram is the place's real review count; its quoted review
// count backs it up until the preview lands, and covers the layouts where the
// histogram isn't readable at all (Maps' split search+place view renders fewer
// than five rows). No total either way → no penalty, rather than a guessed one.
export type DisplayScoreInput = {
  /**
   * Raw net polarity on the app's native −1..1 scale — or the stats it comes
   * from, whose unrounded `ratio` wins over the rounded scorePct. The penalty
   * is applied to the unrounded number, once, here: the web used to feed it the
   * rounded percentage and land a point off the extension.
   */
  score: number | Pick<SortStats, 'scorePct' | 'ratio'>;
  histogram?: Histogram | null;
  googleReviewCount?: number | null;
  removedReviews?: RemovedReviews | null;
};

/**
 * `pct` and `rawPct` are whole percentages; `adjusted` is true when the penalty
 * actually moved the number (a notice Google quoted no numerals in moves
 * nothing). `removedCount` and `placeTotal` are the inputs it resolved, for
 * renderers that explain the adjustment beside the score it adjusted.
 */
export type DisplayScore = {
  pct: number;
  rawPct: number;
  adjusted: boolean;
  removedCount: number;
  placeTotal: number;
};

// A raw score, rather than the stats it comes from.
const isRawScore = (score: DisplayScoreInput['score']): score is number => typeof score === 'number';

export const displayScore = ({ score, histogram, googleReviewCount, removedReviews }: DisplayScoreInput): DisplayScore => {
  const raw = isRawScore(score) ? score : score.ratio ?? score.scorePct / 100;
  const rawPct = Math.round(raw * 100);
  const removedCount = removedCountEstimate(removedReviews);
  const placeTotal = (histogram?.length ? histogramTotal(histogram) : 0) || googleReviewCount || 0;
  const pct = Math.round(scoreWithRemovalPenalty(raw, removedCount, placeTotal) * 100);

  return { pct, rawPct, adjusted: pct !== rawPct, removedCount, placeTotal };
};

export const timeAgo = (ms: number): string => {
  const sec = Math.max(0, (Date.now() - ms) / 1000);

  if (sec < 60) return 'just now';

  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;

  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;

  if (sec < 86400 * 7) return `${Math.floor(sec / 86400)}d ago`;

  if (sec < 86400 * 30) return `${Math.floor(sec / 86400 / 7)}w ago`;

  if (sec < 86400 * 365) return `${Math.floor(sec / 86400 / 30)}mo ago`;

  return `${Math.floor(sec / 86400 / 365)}y ago`;
};

// Google review timestamps come in microseconds (values past ~1e14); normalise
// to ms and render a compact age. Empty string when the payload was undated.
export const reviewAge = (timestamp: number | null): string =>
  timestamp == null ? '' : timeAgo(timestamp > 1e14 ? timestamp / 1000 : timestamp);

// Review-collection loop (paginate → dedup → stop), shared by web + extension.
// Defined after the schema/scoring fns above; it consumes them at call time.
export * from './collect';

// Signing each review request with a Maps page's own BotGuard, for both packages.
export * from './botguard';

// The truescore-web HTTP contract (request / response / stream-event shapes),
// shared by the server, the web client, and the extension.
export * from './wire';

export * from './http';

export * from './ask';

export * from './markdown';

// What reviews say about a topic or a question, as Jev reads them on the server.
export * from './stance';

// A Summary's Receipts: the support policy both packages check summaries by.
export * from './receipts';

// A Reddit Thread as a Tally reads it.
export * from './thread';

export * from './tally-ranking';

// The topic row: topic chips and standouts pooled, ranked and animated alike.
export * from './chip-row';

export * from './summary-draw';

export * from './write';

// Reading fields out of JSON a model didn't finish writing — both packages hit
// the same truncation against the same providers.
export * from './json-salvage';

// The register every review summary's prose shares (Maps verdict, product
// conclusion, keyword and Etsy topic summaries). Without it the model echoes
// its instructions back as labels ("The caveats are real", "Verdict: …").
export const PLAIN_PROSE = `Write plainly, the way someone who read every review would tell a friend: state things about what's reviewed itself. Don't name or comment on the parts of your answer ("the verdict", "the caveats", "the catch", "the bottom line"), and don't vouch for a point ("is real", "genuinely").`;
