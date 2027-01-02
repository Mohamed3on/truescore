import { convertToModelMessages, streamText, type DeepPartial, type LanguageModel, type ModelMessage } from 'ai';
import { z } from 'zod';
import { DEFAULT_PROVIDER, LLM_PROVIDERS, PLAIN_PROSE, questionOf, REASONING_EFFORTS, searchesLeft, searchReviewsTool, writeObject, writeText, type AskMessage, type Summary, type SummaryDraft, type SummaryHighlight, type Provider, type ReasoningEffort, type Thread, type ThreadTurn } from '@truescore/gmaps-shared';
import { modelCall, type ModelSetup } from '@truescore/gmaps-shared/models';
import { aliasesOf, capItems, MAX_ALIASES, MAX_SCORED_ITEMS, salvageStructured } from './summary-parse';
import { removalNote, type Subject } from './summary-subject';

export type { Summary, SummaryHighlight, Provider, ReasoningEffort, Subject };

// The providers all run the same prompts and schema so the models are directly
// comparable (see evals/compare.ts). Their settings are gmaps-shared/models.ts's;
// the server adds its keys and explicit prompt caching (ask() places a
// breakpoint after the Sample). The google provider reads GEMINI_API_KEY (this
// repo's name for it), not the SDK default GOOGLE_GENERATIVE_AI_API_KEY;
// deepseek reads DEEPSEEK_API_KEY, anthropic ANTHROPIC_API_KEY.
const KEYS: Record<Provider, string | undefined> = {
  gemini: process.env.GEMINI_API_KEY ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY,
  openai: process.env.OPENAI_API_KEY,
  deepseek: process.env.DEEPSEEK_API_KEY,
  anthropic: process.env.ANTHROPIC_API_KEY,
};

const serverModel = (provider: Provider, setup: Omit<ModelSetup, 'apiKey'> = {}) => {
  const { model, providerOptions } = modelCall(provider, { apiKey: KEYS[provider], explicitCaching: true, ...setup });

  return { model, providerOptions };
};

// SAFETY: one entry per provider in LLM_PROVIDERS.
export const PROVIDERS = Object.fromEntries(LLM_PROVIDERS.map((p) => [p, serverModel(p)])) as Record<Provider, ReturnType<typeof serverModel>>;

// Validate untrusted request-body overrides against the canonical wire lists
// (gmaps-shared/wire.ts): the server only honors a configured provider/effort,
// never one injected from the body. Unset → DEFAULT_PROVIDER. Gemini/DeepSeek
// ignore reasoningEffort (it's gpt-6-luna only). Anything not on the list,
// a string or not, matches none of it.
export const parseReasoningEffort = (sent: string | undefined): ReasoningEffort | undefined =>
  REASONING_EFFORTS.find((e) => e === sent);

export const parseProvider = (sent: string | undefined): Provider | undefined =>
  LLM_PROVIDERS.find((p) => p === sent);

// Tests swap in a fake model for every call; the server never calls this.
let fakeModel: LanguageModel | null = null;
export const setModel = (fake: LanguageModel | null) => { fakeModel = fake; };

const providerFor = (provider: Provider, effort?: ReasoningEffort) =>
  fakeModel ? { model: fakeModel, providerOptions: {} } : effort && provider === 'openai' ? serverModel(provider, { reasoningEffort: effort }) : PROVIDERS[provider];

// evals/compare.ts hooks this to collect per-call token usage; the server
// never sets it.
type UsageEvent = { provider: Provider; call: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };

let onUsage: ((u: UsageEvent) => void) | undefined;
export const setOnUsage = (fn: typeof onUsage) => { onUsage = fn; };

const report = (provider: Provider, call: string, u: { inputTokens?: number; outputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number } }) =>
  onUsage?.({
    provider, call, inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0,
    cacheReadTokens: u.inputTokenDetails?.cacheReadTokens ?? 0, cacheWriteTokens: u.inputTokenDetails?.cacheWriteTokens ?? 0,
  });

const NOTES = `On factual disagreements (price, hours), trust the more recent review. Reviews come first; fold in general knowledge where they're silent.`;

// Reviews bought or pushed for make the score itself suspect, so even one
// reviewer saying so leads the Summary instead of sitting among its downsides.
const SOLICITED = `the place pushes for reviews or ratings (staff asking for 5 stars or not leaving until you post one, a freebie or discount for a review), which makes its rating less trustworthy`;

// Deliberately shape-only (plus the sentiment enum): an eval'd attempt to move
// the field instructions into .describe() + min/max bounds regressed both
// providers — nano leaked reasoning into items and named cities as
// alternatives, gemini's highlights shrank and valueForMoney came back
// Infinity. Field semantics and content hygiene (no duplicates, no placeholder
// entries) live in structuredRequest's prompt; the code only caps the fan-out (capItems).
const SENTIMENTS = ['positive', 'negative', 'neutral'] as const;

// Divided topics per summary, each side a point checked against the reviews.
const MAX_DIVIDED = 5;

// `divided` is written first: after the highlights, its sides are in them already.
const HIGHLIGHTS_SCHEMA = z.object({
  divided: z.array(z.object({ topic: z.string(), item: z.string(), liked: z.string(), disliked: z.string() })),
  highlights: z.array(
    z.object({
      text: z.string(),
      sentiment: z.enum(SENTIMENTS),
    }),
  ),
  items: z.array(z.string()),
  alternatives: z.array(z.string()),
  valueForMoney: z.number().int().nullable(),
});

const reviewBlock = (texts: string[]) => texts.join('\n\n');

const subjectOf = (place: string, filter?: string) => {
  const p = place || 'this place';

  return filter ? `"${filter}" at ${p}` : p;
};

// The structured half of summarize(): its exact prompt, schema and output cap.
// evals/latency.ts times this same request across models.
export const structuredRequest = ({ placeName, reviewTexts, removedReviews }: Subject, filterQuery?: string) => {
  const removal = removalNote(removedReviews);

  return {
    maxOutputTokens: 8192,
    schema: HIGHLIGHTS_SCHEMA,
    prompt: `${reviewBlock(reviewTexts)}\n\n---\n\nExtract highlights about ${subjectOf(placeName, filterQuery)} and rate its value for money.

divided: the topics reviewers disagree on, 2+ liking it and 2+ disliking it, the most-mentioned first, at most ${MAX_DIVIDED} — topic: the one thing both sides speak of, in a word or two and without the verdict ("Portions", not "Small portions"); item: the entry of items below that the topic is, spelled as it is there, or an empty string when it's none of them; liked: in one line that names it, as each line is counted on its own ("The portions are generous and filling"), all that those who like it say of it; disliked: likewise, all that those who don't say of that same thing, and nothing else they complain of. Where one side has a single reviewer or none, it isn't divided and has no entry here: never write a side nobody takes. An empty list if reviewers disagree on nothing.${filterQuery ? ` A divided topic is never "${filterQuery}" itself: it's the one thing about it that reviewers disagree on.` : ''}

Each highlight: text (one concrete line, ≤20 words, specifics over adjectives), sentiment (positive/negative/neutral). A highlight takes one side only, never two ("too loud for some, lively for others"), and none is about a divided topic: everything reviewers say for or against one goes in its two lines.

valueForMoney: what reviewers say about the price for what they got, from the reviews alone, never general knowledge:
1 overpriced: it costs too much for what you get (a rip-off, not worth the money)
2 pricey: expensive, without saying whether it's worth it
3 fair: the price matches what you get (fair, reasonable, or expensive but worth it)
4 good: you get a lot for the price (good or great value)
5 bargain: very cheap for what you get (a steal)
Weigh every review that judges the price by how many say each; when they're split, land between the sides. A price named without a verdict ("€14 for brunch") doesn't judge it. null when fewer than two reviews judge the price.

Also list items: up to ${MAX_SCORED_ITEMS} concrete things reviewers single out as what this place is known for — animals, exhibits, rides, dishes, drinks, products, a viewpoint, a named feature, anything specific people come for. Give each as a short label-search keyword biased toward recall: the term is searched against all reviews, so prefer the broadest word reviewers actually repeat — a term only one or two reviews contain makes a useless chip. One word when possible; drop prices, sizes, and qualifiers ("brunch menu €14" → "brunch", "Western Lowland Gorilla" → "gorilla"). Spell normally — never glue words together ("patatas bravas" → "bravas", not "patatasbravas"). Split a compound like "salmon avocado toast" into "salmon", "avocado". Keep a phrase only when the bare word is too ambiguous to search ("dirty" alone catches "dirty table", so "dirty burger"; "dulce de leche", not "leche"). Skip generic qualities every place has — service, staff, cleanliness, value. These must be things at THIS place. Empty list if nothing specific stands out.

Separately, list alternatives: proper names of OTHER places reviewers say are BETTER than this one — somewhere they'd rather go because it beats this place (common when they call this place overrated). Better only: skip any place mentioned as worse, or that reviewers say this place beats. Can be anywhere — a nearby swap or a better one in another city/country, not just local substitutes. Names only — never put these in items, since a place named as a better alternative is not a feature of this one. Use the short name reviewers actually write ("BrunchIt", not "BrunchIt Café & Terrace") so searching mentions of it matches. Empty list if reviewers name none.

In both lists each entry appears once — no duplicates or spelling variants of the same term — and an empty list is an empty array with no placeholder entry.

If any reviewer says ${SOLICITED}, the first highlight is a negative one saying so.

${NOTES}${removal ? `\n\n${removal} If they do, add one negative highlight for it.` : ''}`,
  };
};

// Structured-output mode mangles markdown prose (Gemini strips \n\n inside
// string fields), so the prose verdict and structured highlights run as two
// parallel calls. Input tokens overlap on the review block; output is clean
// both ways.
//
// `removedReviews` on the subject (Google's takedown notice) is appended to both
// prompts via removalNote so the verdict is weighed as survivor-only; the model
// only speaks of it when the surviving text corroborates it (the UI already
// shows Google's banner).
// `onDraft` gets the summary as far as it's written (the verdict and the
// highlights so far) each time either grows; both halves then stream.
export async function summarize({ placeName, reviewTexts, removedReviews }: Subject, filterQuery?: string, provider: Provider = DEFAULT_PROVIDER, reasoningEffort?: ReasoningEffort, onDraft?: (draft: SummaryDraft) => void): Promise<Summary> {
  const { model, providerOptions } = providerFor(provider, reasoningEffort);
  const subject = subjectOf(placeName, filterQuery);
  const block = reviewBlock(reviewTexts);
  const removal = removalNote(removedReviews);

  const verdictPrompt = `${block}\n\n---\n\nSum up ${subject} in a few sentences: what stands out and whether it's worth it. Keep it about this place: only point to another place when many reviewers repeatedly name the same one as better — never a place they say is worse or that this place beats — and a one-off mention stays out, since alternatives are surfaced separately. Include a downside only if the reviews raise it — don't invent one. **Bold** specifics. Markdown prose, no headings or bullets. Max 75 words. If any reviewer says ${SOLICITED}, open with that in bold. ${PLAIN_PROSE}

${NOTES}${removal ? `\n\n${removal}` : ''}`;

  const draft: SummaryDraft = { verdict: '', highlights: [] };
  const drafting = onDraft && ((part: Partial<SummaryDraft>) => onDraft(Object.assign(draft, part)));

  const [verdict, structured] = await Promise.all([
    writeText({ model, providerOptions, maxOutputTokens: 4096, prompt: verdictPrompt }, drafting && ((verdict) => drafting({ verdict }))).then((r) => {
      report(provider, 'verdict', r.usage);

      return r.text;
    }),
    // A sentiment still being written reads as neutral, not as half a word.
    writeObject({ model, providerOptions, ...structuredRequest({ placeName, reviewTexts, removedReviews }, filterQuery) }, drafting && ((partial) => drafting({
      divided: (partial.divided ?? []).flatMap((t) => (t?.topic ? [{ topic: t.topic, liked: t.liked ?? '', disliked: t.disliked ?? '' }] : [])),
      highlights: (partial.highlights ?? []).flatMap((h) => (h?.text ? [{ text: h.text, sentiment: SENTIMENTS.find((s) => s === h.sentiment) ?? 'neutral' }] : [])),
    })), salvageStructured)
      .then((r) => {
        if (r.usage) report(provider, 'structured', r.usage);

        const items = capItems(r.object.items);
        // A topic's item is one only when it's a standout of this summary.
        const divided = r.object.divided.slice(0, MAX_DIVIDED).map(({ item, ...t }) => (item && items.includes(item) ? { ...t, item } : t));

        return { ...r.object, divided, valueForMoney: r.object.valueForMoney ?? undefined, items, alternatives: capItems(r.object.alternatives) };
      }),
  ]);

  return { verdict: verdict.trim(), ...structured };
}

// Each provider at its lowest reasoning, for the aliases call. An eval's extra
// contestant (evals/candidates.ts) runs as it is.
const NO_REASONING: Partial<typeof PROVIDERS> = Object.fromEntries(LLM_PROVIDERS.map((p) => [p, serverModel(p, { noReasoning: true })]));

// The other names reviewers write for each of a summary's items (Summary.aliases),
// so a standout searches them all and a topic chip going by one pools into it.
// Its own call, so the summary's prompt stays as it was: asked for there, the
// bullets dropped dishes (2026-10-17: Bar La Pilareta's vermouth went from 8 of
// 12 runs to 0 of 9). Without reasoning it takes ~2-3s on Luna, ~4s on Sonnet,
// run beside the receipts. Sonnet 5.6 can still think a little here, and that
// counts toward the cap, so it's well above what the aliases need.
const ALIASES_SCHEMA = z.object({ items: z.array(z.object({ name: z.string(), aliases: z.array(z.string()) })) });

export const aliasesRequest = ({ placeName, reviewTexts }: Subject, items: string[]) => ({
  maxOutputTokens: 4096,
  schema: ALIASES_SCHEMA,
  prompt: `${reviewBlock(reviewTexts)}\n\n---\n\nReviewers of ${placeName || 'this place'} single out these things: ${items.map((i) => `"${i}"`).join(', ')}. For each, by its name exactly as given, list up to ${MAX_ALIASES} aliases, the ones the reviews write most often first: other names the reviews write for exactly the same thing — another spelling or transliteration ("kofta": "kufta", "köfte") or another name for it, in any language ("eggplant": "aubergine"). Each alias is searched as that thing, so never a broader thing ("noodles" for "ramen"), an ingredient ("beans" for "chili"), a similar thing ("cappuccino" for "latte"), or another of these things. Skip variants that differ only in capital letters, accents or hyphens: the search already matches those.`,
});

// None when the call fails: the summary stands without them.
export async function aliasesFor(subject: Subject, items: string[] | undefined, provider: Provider = DEFAULT_PROVIDER): Promise<Summary['aliases']> {
  if (!items?.length) return undefined;
  const { model, providerOptions } = (!fakeModel && NO_REASONING[provider]) || providerFor(provider);

  try {
    const r = await writeObject({ model, providerOptions, ...aliasesRequest(subject, items) });

    if (r.usage) report(provider, 'aliases', r.usage);

    return aliasesOf(items, r.object.items);
  } catch (e) {
    console.warn('[aliases]', e instanceof Error ? e.message : e);

    return undefined;
  }
}

const SEARCH_NOTE = `The reviews given are a sample; the rest can say otherwise. Unless the sample clearly settles the question, call searchReviews before answering: it searches every review of this place. Check specifics such as what is allowed, accepted or charged even when the sample seems to answer them. Search the few words a review answering it would use, in English and in the language(s) the reviews are written in, with plurals and close synonyms, joined with " OR " (dog OR dogs OR Hund OR Hunde).`;

// What every Ask shares leads the prompt — these instructions and the tool —
// then the place's Sample, closed by a cache breakpoint; only the scope and
// question vary after it. Each round and each new question on a place then
// reads everything up to the Sample back from the provider's prompt cache.
// The Sample is a system message: the last round's toolChoice 'none' drops
// Anthropic's cached messages, not its cached system prompt.
const ASK_INSTRUCTIONS = `Answer the question about the place using its reviews. Be concise. Name specifics (prices, hours, names) when relevant. Quote reviewer phrasing inline ("...") when it directly answers. If reviewers disagree or don't cover it, say so.

${NOTES}

${SEARCH_NOTE}`;

const CACHE_BREAKPOINT = {
  openai: { promptCacheBreakpoint: { mode: 'explicit' as const } },
  anthropic: { cacheControl: { type: 'ephemeral' as const } },
};

const SEARCH_DESCRIPTION = 'Search every review of this place, not just the sample, for any of the terms. Returns how many reviews match (found); their TrueScore (scorePct: the net share of trusted reviewers rating 5★ over 1★, from -100 to 100, resting on trustedReviews of them — cite it when it helps); and the matches not already in the sample (reviews).';

const SITE_ASK_INSTRUCTIONS = 'Answer the question about the item using its reviews. Be concise, quote specific evidence when helpful, and say when reviewers disagree or the available reviews do not answer. The reviews given are a sample. If it does not settle the question, search for short terms reviewers would use, including synonyms and terms in their language. Join alternate terms with " OR ". Some sites only make a sample of reviews searchable, so treat an empty search as no match in the available reviews.';

const SITE_SEARCH_DESCRIPTION = 'Search the reviews available from this site. Returns the match count (found), the net-positive percentage on the site’s rating scale when available (scorePct), and matching review text outside the sample (reviews).';

export type AskOptions = { filterQuery?: string; provider?: Provider; reasoningEffort?: ReasoningEffort; abortSignal?: AbortSignal; scope?: 'site' };

// One round of an Ask (see AskMessage): the model streams the Answer, or calls
// for Searches, which end the round.
export async function ask({ placeName, reviewTexts, removedReviews }: Subject, messages: AskMessage[], { filterQuery, provider = DEFAULT_PROVIDER, reasoningEffort, abortSignal, scope }: AskOptions = {}) {
  const { model, providerOptions } = providerFor(provider, reasoningEffort);
  const removal = removalNote(removedReviews);
  const tools = { searchReviews: searchReviewsTool(reviewTexts, scope === 'site' ? SITE_SEARCH_DESCRIPTION : SEARCH_DESCRIPTION) };
  const history = await convertToModelMessages(messages.slice(1), { tools });

  return streamText({
    model, providerOptions, maxOutputTokens: 32768, abortSignal,
    instructions: [
      { role: 'system', content: scope === 'site' ? SITE_ASK_INSTRUCTIONS : ASK_INSTRUCTIONS },
      { role: 'system', content: reviewBlock(reviewTexts), providerOptions: CACHE_BREAKPOINT },
    ],
    messages: [{
      role: 'user',
      content: `${removal ? `${removal}\n\n` : ''}About: ${subjectOf(placeName, filterQuery)}\n\nQuestion: ${questionOf(messages)}`,
    }, ...history],
    tools,
    toolChoice: searchesLeft(history) ? 'auto' : 'none',
    onFinish: ({ usage }) => report(provider, 'ask', usage),
  });
}

// ---- A Reddit Thread's Options (the Tally, CONTEXT.md) ----

// Shape-only like HIGHLIGHTS_SCHEMA: what each field holds lives in the prompt.
const OPTIONS_SCHEMA = z.object({
  options: z.array(z.object({
    name: z.string(),
    aliases: z.array(z.string()),
    titles: z.array(z.object({ name: z.string(), aliases: z.array(z.string()) })),
  })),
});

export type ThreadOption = z.infer<typeof OPTIONS_SCHEMA>['options'][number];

// An Option as far as the model has written it, checked by nothing until the
// list ends.
export type StreamedOption = DeepPartial<ThreadOption> | undefined;

// The question and its answers, as both calls on them read them (the listing,
// the suggested questions).
const answersOf = (question: string, comments: string[]) => `Question:\n${question}\n\n---\n\nAnswers:\n\n${comments.join('\n\n')}\n\n---\n\n`;

const LIST_OPTIONS = `List the Options: the things these answers put forward, or argue against, as answers to the question, whatever kind of thing it asks for: a product, a course, a technique, a store, a place, a dish, a way of doing it. Where it asks for more than one thing ("which… and how much"), list only the answers to which. An answer covering everything or nothing ("anything savory", "everything", "none") is an Option too, unless the question asks for a particular one (the best, the most dangerous) or gives a list it answers; such answers that mean the same are one. Include one even if a single answer names it, and one they only argue against. An answer naming several puts forward each: list them apart, never two joined in one Option ("soups and stews").

Use two levels when the answers name makers: each Option is the maker (a brand, a creator, a company) and its titles are the specific products, courses or models named under it. A thing with no maker named in the thread is an Option of its own, with no titles. Name a title only when the answers give the product a name of its own ("WH-1000XM5", "QuietComfort Ultra"); a description ("their wireless pair", "the double one") is not a title. Give each name in its usual full form ("Sony"; "WH-1000XM5").

aliases: every other way the answers write it, exactly as written: first names, surnames, nicknames, abbreviations, misspellings, partial titles ("Sonys", "Soni"; "XM5", "1000xm5"), so that searching for any of them finds every answer speaking of it. Skip variants that differ only in capital letters or punctuation ("sony", "Sony's", "WH 1000XM5"): the search already matches those. A title's aliases never include its maker's name alone, and an alias that could just as well mean another Option or title (a first name two of them share, a title two makers both use) is left out.

Not Options: answers to another question than this one (the store a product came from, where it asks which product to get), general advice ("try before you buy"), kinds of thing where it asks for a particular one ("wireless ones", "an open-back pair", where it asks which headphones), or the asker's own situation. Each Option and title once.`;

// The listing call's exact prompt, schema and output cap. The model only names
// the Options and how the thread writes them; it never counts. Jev reads every
// comment naming one (web/tally.ts), so a title's aliases must not repeat its
// maker's, or every mention of the maker would be read as one of the title.
export const optionsRequest = (question: string, comments: string[]) => ({
  maxOutputTokens: 8192,
  schema: OPTIONS_SCHEMA,
  prompt: answersOf(question, comments) + LIST_OPTIONS,
});

// Streams the listing: each Option goes to `onOption` once the model has moved
// on to the next one (the last when the list ends), so counting it can start
// while the rest are still being written.
export async function listOptions(question: string, comments: string[], onOption: (o: StreamedOption) => void, provider: Provider = DEFAULT_PROVIDER, reasoningEffort?: ReasoningEffort): Promise<ThreadOption[]> {
  const { model, providerOptions } = providerFor(provider, reasoningEffort);
  let sent = 0;

  const listing = await writeObject({ model, providerOptions, ...optionsRequest(question, comments) }, (partial) => {
    const options = partial.options ?? [];

    while (sent < options.length - 1) onOption(options[sent++]);
  });

  const { options } = listing.object;

  while (sent < options.length) onOption(options[sent++]!);

  if (listing.usage) report(provider, 'options', listing.usage);

  return options;
}

// A listing made in parts (web/tally.ts) put right: each part was listed without
// seeing the others, so one thing (or title) can be there under two names, and a broad kind
// can stand beside the particular ones a single list would have kept to. Only
// numbers come back, so it takes a second whatever the list's length.
export const sortOutRequest = (question: string, options: ThreadOption[]) => {
  let n = 0;
  const line = ({ name, aliases }: { name: string; aliases: string[] }) => `${++n}. ${name}${aliases.length ? ` (also written ${aliases.join(', ')})` : ''}`;

  return {
    maxOutputTokens: 4096,
    schema: z.object({ same: z.array(z.array(z.number().int())), drop: z.array(z.number().int()) }),
    prompt: `Question:\n${question}\n\n---\n\nOptions its answers put forward, listed from separate parts of them, each maker with its titles under it:\n\n${options.map((o) => [line(o), ...o.titles.map((t) => `   ${line(t)}`)].join('\n')).join('\n')}\n\n---\n\nsame: each set of numbers that are one and the same Option, or one and the same title of a maker, under different names (singular and plural, a short and a full name, a loose name for a maker's one such product, a reworded description, blanket answers that mean the same), the best name first. Things that are only alike, or one a variant of the other, are not the same.\n\ndrop: the numbers that aren't an answer of their own beside the rest: a broad kind of thing, or an answer that leaves the choice open ("whatever suits you"), where the question asks for a particular one and particular ones are listed, several things joined in one, or the asker's own situation. Keep anything you're unsure of.\n\nEmpty lists when there are none.`,
  };
};

export async function sortOutOptions(question: string, options: ThreadOption[], provider: Provider = DEFAULT_PROVIDER): Promise<{ same: number[][]; drop: number[] }> {
  const { model, providerOptions } = (!fakeModel && NO_REASONING[provider]) || providerFor(provider);
  const r = await writeObject({ model, providerOptions, ...sortOutRequest(question, options) });

  if (r.usage) report(provider, 'sort out', r.usage);

  return r.object;
}

// Questions the answers answer, offered to tally in place of the post's (a
// thread that asks "X vs Y, opinions?" is answered by "which do you prefer?").
// A call of its own: asked of the listing call too, they cost it Options; and
// the two calls can't share a prompt cache, since their schemas lead the prompt.
export const questionsRequest = (question: string, comments: string[]) => ({
  maxOutputTokens: 4096,
  schema: z.object({ questions: z.array(z.string()) }),
  prompt: `${answersOf(question, comments)}Write two or three short questions that these answers (the most upvoted) most directly answer, as the asker could have put them, in the question's language. Keep what the question asks for (the best, the worst, the most dangerous). Where the answers choose among things, ask it as that choice, naming the main ones ("Which do you prefer: Sony, Bose, both, or something else?").`,
});

export async function suggestQuestions(question: string, comments: string[], provider: Provider = DEFAULT_PROVIDER, reasoningEffort?: ReasoningEffort): Promise<string[]> {
  const { model, providerOptions } = providerFor(provider, reasoningEffort);
  const r = await writeObject({ model, providerOptions, ...questionsRequest(question, comments) });

  if (r.usage) report(provider, 'questions', r.usage);

  return r.object.questions;
}

// The one question the Tally counts answers to when the user asks none: what
// the answers answer, in a line, rather than the whole post. Without reasoning,
// since every Tally waits for it.
export const questionRequest = (question: string, comments: string[]) => ({
  maxOutputTokens: 4096,
  schema: z.object({ question: z.string() }),
  prompt: `${answersOf(question, comments)}Write the one short question these answers (the most upvoted) most directly answer, as the asker could have put it, in the question's language. Keep what the question asks for (the best, the worst, the most dangerous) and the limits it sets.`,
});

export async function pickQuestion(question: string, comments: string[], provider: Provider = DEFAULT_PROVIDER): Promise<string> {
  const { model, providerOptions } = (!fakeModel && NO_REASONING[provider]) || providerFor(provider);
  const r = await writeObject({ model, providerOptions, ...questionRequest(question, comments) });

  if (r.usage) report(provider, 'question', r.usage);

  return r.object.question.trim();
}

// Why people back or warn against each Option, in a line, written only from
// the comments that name it (the ones Jev reads), so it can't stray from the
// Tally beside it. Reasons, never counts. One field per
// Option, under its key: given a list, the model wrote one line per course and
// every line after it landed on the next Option.
// Each comment goes in once, numbered, and each Option lists the numbers of
// the comments naming it: a comment naming three Options isn't paid for three
// times.
type ReasonGroup = { key: string; option: string; comments: number[] };

export const reasonsRequest = (question: string, comments: string[], groups: ReasonGroup[]) => ({
  maxOutputTokens: 4096,
  schema: z.object(Object.fromEntries(groups.map((g) => [g.key, z.string()]))),
  prompt: `Question:\n${question}\n\n---\n\nComments:\n\n${comments.map((c, i) => `[${i + 1}] ${c}`).join('\n\n')}\n\n---\n\nOptions, each with the comments that name it:\n${groups.map((g) => `${g.key} (${g.option}): ${g.comments.map((i) => i + 1).join(', ')}`).join('\n')}\n\nUnder each option's key, say in one line of at most 20 words why its comments rate it well or badly: what they like about it and what they warn about, in their own reasons, not general knowledge. Describe the option; don't address the asker. No counts, shares or votes: those are shown beside it.`,
});

// Streams each line to `onReason` once the model has started the next key (the
// model writes them in the schema's order), the last when it ends.
export async function explainOptions(question: string, comments: string[], groups: ReasonGroup[], onReason: (key: string, why: string) => void, provider: Provider = DEFAULT_PROVIDER, reasoningEffort?: ReasoningEffort): Promise<Record<string, string>> {
  const { model, providerOptions } = providerFor(provider, reasoningEffort);
  const keys = groups.map((g) => g.key);
  let sent = 0;

  const writing = await writeObject({ model, providerOptions, ...reasonsRequest(question, comments, groups) }, (partial) => {
    while (sent < keys.length - 1 && partial[keys[sent + 1]!] !== undefined) {
      onReason(keys[sent]!, String(partial[keys[sent]!] ?? ''));
      sent++;
    }
  });

  const reasons = writing.object;

  while (sent < keys.length) { onReason(keys[sent]!, reasons[keys[sent]!] ?? ''); sent++; }

  if (writing.usage) report(provider, 'reasons', writing.usage);

  return reasons;
}

// ---- A question asked of a Reddit Thread (CONTEXT.md: Ask) ----

// The whole Thread goes in: what a page loads runs to a few thousand tokens, so
// there's nothing to search. As in an Ask, the instructions and the Thread lead
// the prompt, closed by a cache breakpoint, so a follow-up reads them back from
// the provider's prompt cache.
const THREAD_ASK_INSTRUCTIONS = `Answer the question about this Reddit thread from its post and comments. Be concise. Quote commenters' own words inline ("...") when they answer it directly. Cite the comments each sentence rests on by id in brackets at the end of that sentence: [k3j9x2a], or [k3j9x2a, m2n4p1q] for several. Weigh how many people say something and how many points their comments have: what many say, or a comment with many points, outweighs a lone comment. Say so when commenters disagree, and when the thread doesn't answer the question. Answer in the language of the question.`;

// The comments the model reads, in the page's order, up to this many characters.
const THREAD_CHARS = 300_000;

// The Thread as the model reads it: the post, then each comment the page loaded
// with its id, author (OP for the post's), points and the comment it replies
// to. Bots' notes are left out.
const threadBlock = ({ title, text, author, comments }: Thread) => {
  const who = (name: string) => `u/${name}${name === author ? ' (OP)' : ''}`;
  let chars = 0;

  const lines = comments.filter((c) => !c.bot)
    .map((c) => `[${c.id}] ${who(c.author)} · ${c.score} points${c.parentId ? ` · replying to [${c.parentId}]` : ''}\n${c.body}`)
    .filter((c) => (chars += c.length) <= THREAD_CHARS);

  return `Post${author ? ` by ${who(author)}` : ''}: ${title}\n\n${text}\n\n---\n\nComments:\n\n${lines.join('\n\n')}`.toWellFormed();
};

// An answer's exact instructions and messages: the Thread with the first
// question, then each question asked since, after the answer before it.
export const threadAskRequest = (thread: Thread, chat: ThreadTurn[]) => ({
  instructions: THREAD_ASK_INSTRUCTIONS,
  messages: chat.flatMap(({ question, answer }, i): ModelMessage[] => [
    {
      role: 'user',
      content: i ? `Question: ${question}` : [
        { type: 'text', text: threadBlock(thread), providerOptions: CACHE_BREAKPOINT },
        { type: 'text', text: `\n\n---\n\nQuestion: ${question}` },
      ],
    },
    ...(answer === undefined ? [] : [{ role: 'assistant' as const, content: answer }]),
  ]),
});

// The answer to the last question in `chat`, each piece of its text to
// `onText` as the model writes it.
export async function askThread(thread: Thread, chat: ThreadTurn[], onText: (text: string) => void, { provider = DEFAULT_PROVIDER, reasoningEffort, abortSignal }: AskOptions = {}): Promise<string> {
  const { model, providerOptions } = providerFor(provider, reasoningEffort);
  let sent = 0;

  const { text: answer, usage } = await writeText({ model, providerOptions, maxOutputTokens: 32768, abortSignal, ...threadAskRequest(thread, chat) }, (text) => {
    onText(text.slice(sent));
    sent = text.length;
  });

  report(provider, 'thread-ask', usage);

  return answer;
}
