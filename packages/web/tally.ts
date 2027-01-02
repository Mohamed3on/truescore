import { countsInTally, MIN_TALLY_PEOPLE, normalizeQuestion, stripAccents, type ListedOption, type LlmOverrides, type OptionTally, type Stance, type TallyCount, type TallyEvent, type Thread, type ThreadComment, type ThreadTurn } from '@truescore/gmaps-shared';
import { z } from 'zod';
import { db } from './db';
import { askedAboutFor, asksForThingsFor, describedFor, groupAnswersFor, optionStancesFor, putsForwardFor } from './jev';
import { askThread, explainOptions, listOptions, optionsRequest, pickQuestion, sortOutOptions, sortOutRequest, questionRequest, questionsRequest, reasonsRequest, suggestQuestions, threadAskRequest, type AskOptions, type StreamedOption, type ThreadOption } from './llm';

// A Reddit Thread's Tally (CONTEXT.md). The model lists the Options and how the
// thread writes them; Jev reads what each comment naming one says of it; the
// counting is done here. The model never counts.

// Guards on what a client sends: more comments than a page loads, or a comment
// longer than Reddit allows, is cut.
const MAX_COMMENTS = 2_000;
const MAX_BODY = 10_000;
const MAX_QUESTION = 3_000;

// The comments the model reads to list Options, in the page's order, up to this
// many characters.
const LIST_CHARS = 300_000;

// The strings in a list, anything else in it dropped; none when it isn't one.
export const STRINGS = z.array(z.string().optional().catch(undefined)).catch([]).transform((list) => list.filter((s) => s !== undefined));

// A comment as a client sent it, kept when it has an id and a body.
const SENT_COMMENT = z.object({
  id: z.string(),
  parentId: z.string().nullable().catch(null),
  author: z.string().catch(''),
  score: z.number().catch(0),
  body: z.string(),
  bot: z.unknown().optional(),
});

// The Thread a client sent (TallyRequest, ThreadAskRequest); null when it
// isn't one.
export const SENT_THREAD = z.object({
  id: z.string(),
  title: z.string().catch(''),
  text: z.string().catch(''),
  author: z.string().catch(''),
  comments: z.array(z.unknown()),
}).transform(({ id, title, text, author, comments }): Thread => {
  const kept = comments.slice(0, MAX_COMMENTS).flatMap((sent): ThreadComment[] => {
    const c = SENT_COMMENT.safeParse(sent);

    if (!c.success) return [];
    const comment = { id: c.data.id, parentId: c.data.parentId, author: c.data.author || '[deleted]', score: c.data.score, body: c.data.body.slice(0, MAX_BODY) };

    return [c.data.bot ? { ...comment, bot: true } : comment];
  });

  return author ? { id, title, text, author, comments: kept } : { id, title, text, comments: kept };
}).nullable().catch(null);

// The questions asked of a Thread so far (ThreadAskRequest): the last
// MAX_TURNS, each with its answer but the one to answer. null without one.
const MAX_TURNS = 11;

const SENT_TURN = z.object({ question: z.string(), answer: z.string().optional().catch(undefined) });

export const SENT_CHAT = z.array(SENT_TURN.nullable().catch(null)).catch([]).transform((turns): ThreadTurn[] | null => {
  const asked = turns.flatMap((t) => (t?.question.trim() ? [t] : [])).slice(-MAX_TURNS);
  const last = asked.pop();

  if (!last) return null;

  return [
    ...asked.flatMap((t) => (t.answer === undefined ? [] : [{ question: t.question.slice(0, MAX_QUESTION), answer: t.answer.slice(0, MAX_BODY) }])),
    { question: last.question.slice(0, MAX_QUESTION) },
  ];
});

// The user's own Tally question (TallyRequest), if a string.
export const SENT_QUESTION = z.string().optional().catch(undefined);

// The question every comment answers: the post's title and text.
const questionOf = ({ title, text }: Thread) => `${title}\n\n${text.slice(0, MAX_QUESTION)}`.trim();

// Text as its words, to find a name in it whole: "Sony's" holds "sony", and a
// link's slug splits at its hyphens.
const words = (s: string) => ` ${stripAccents(s.toLowerCase()).replace(/[^a-z0-9]+/g, ' ').trim()} `;
const keyOf = (name: string) => words(name).trim().replace(/ /g, '-');

// Each name as written, with an s on the end ("gordon ryans", "Sonys") and, for
// a name of several words, run together ("toehold").
const needles = (ns: string[]) => [...new Set(ns.map(words))].filter((n) => n.trim().length > 1)
  .flatMap((n) => [...new Set([n, ` ${n.trim().replace(/ /g, '')} `])]).flatMap((n) => [n, `${n.trimEnd()}s `]);

// Whether a text holds one of the needles, once the `hidden` ones are blanked
// out in turn. Blanking only takes words away, so a hidden needle whose first
// word the text lacks is never there: only the rest are looked for, since a
// thread can list a couple of hundred Options, each hiding all the others.
const sayer = (ns: string[], hidden: string[] = []) => {
  const byWord = Map.groupBy(hidden.map((h, i) => [i, h] as const), ([, h]) => h.split(' ')[1]!);

  return (text: string) => {
    for (const [, h] of [...new Set(text.split(' '))].flatMap((w) => byWord.get(w) ?? []).sort(([a], [b]) => a - b))
      while (text.includes(h)) text = text.replace(h, ' ');

    return ns.some((n) => text.includes(n));
  };
};

const postOf = (thread: Thread) => words(`${thread.title} ${thread.text}`);

// The counted comments that name any of `names`, or reply to a comment (or, at
// the top, a post) that does: a bare "this" speaks of what its parent named.
// Only the parent: a reply further down a side conversation ("does it fold
// flat?") can't be told apart from talk of another Option. Nor a parent, or
// post, that names one of `rivals` too (the thread's other Options, or a
// title's siblings): a reply to a comparison of three strollers, or to a
// brand's case made with three of its models, speaks of none of them alone,
// and Jev would hand its agreement, or its quibble, to each. Except the
// `group` answers: "none of those are bad" speaks of each thing the post
// lists (groupAnswersOf). Nor a post that names it only as background, not
// to ask about it (`asked`, askedOf): under "Rewe's are the worst, where
// else?" an answer speaks of somewhere else. A name inside a rival's isn't
// one: "Pepsi Max" in "Pepsi Max 10/10", not in "Pepsi Max Lemon". A comment
// Jev `picked` as speaking of it in its own words (pickedOf) counts as one
// naming it. Only these are read, so the rest of a thread costs nothing.
export const naming = (thread: Thread, names: string[], rivals: string[] = [], group: ReadonlySet<string> = new Set(), asked = true, picked: ReadonlySet<string> = new Set()): ThreadComment[] => {
  const theirs = needles(rivals);
  const says = sayer(needles(names), theirs), rival = sayer(theirs);
  const byId = new Map(thread.comments.map((c) => [c.id, c]));
  const post = postOf(thread);
  const listed = says(post), inPost = asked && listed && !rival(post);

  return thread.comments.filter((c) => {
    if (!countsInTally(c)) return false;
    const parent = c.parentId ? words(byId.get(c.parentId)?.body ?? '') : undefined;

    return says(words(c.body)) || picked.has(c.id) || (parent !== undefined
      ? (says(parent) || picked.has(c.parentId!)) && !rival(parent)
      : inPost || (listed && group.has(c.id)));
  });
};

// What several reads say together: for or against when they agree, mixed when
// they disagree or only mention it, nothing when none speaks of it.
export const combine = (stances: Iterable<Stance | undefined>): Stance | undefined => {
  let praise = false, complain = false, mixed = false;

  for (const s of stances) {
    if (s === 'praise') praise = true;
    else if (s === 'complain') complain = true;
    else if (s === 'mixed') mixed = true;
  }

  return praise && complain ? 'mixed' : praise ? 'praise' : complain ? 'complain' : mixed ? 'mixed' : undefined;
};

// Each commenter once, by what their comments say together, and the upvotes of
// the comments for and against. `reads` holds counted comments only.
// Who wrote a comment: comments by deleted accounts can't be told apart, so
// each is its own person.
const personOf = (c: ThreadComment) => (c.author === '[deleted]' ? `[deleted]:${c.id}` : c.author);

// What a person's word adds: more the more it was upvoted, but by less each time, 2 at
// ten upvotes and 4 at a thousand, so one huge comment can't outvote a crowd.
const worthOf = (upvotes: number) => 1 + Math.log10(1 + Math.max(0, upvotes));

export const countOf = (thread: Thread, reads: Record<string, Stance>): TallyCount => {
  const people = new Map<string, { stance: Stance; score: number }[]>();
  const count: TallyCount = { for: 0, against: 0, mixed: 0, upFor: 0, upAgainst: 0, weight: 0 };

  for (const c of thread.comments) {
    const s = reads[c.id];

    if (!s || s === 'off') continue;
    people.set(personOf(c), [...(people.get(personOf(c)) ?? []), { stance: s, score: c.score }]);

    if (s === 'praise') count.upFor += c.score;
    else if (s === 'complain') count.upAgainst += c.score;
  }

  for (const said of people.values()) {
    const s = combine(said.map(({ stance }) => stance));
    const worth = worthOf(said.reduce((n, { stance, score }) => n + (stance === s ? score : 0), 0));

    if (s === 'praise') {
      count.for++;
      count.weight += worth;
    } else if (s === 'complain') {
      count.against++;
      count.weight -= worth;
    } else if (s) count.mixed++;
  }

  return count;
};

const also = (aliases: string[]) => (aliases.length ? `; also written ${aliases.join(', ')}` : '');

// Each title carries its maker's name, so another maker's course of the same
// name reads as not about it.
type Title = ThreadOption['titles'][number];

const titleOf = (o: ThreadOption, t: Title) => `${o.name}'s ${t.name}`;

const describeOption = (o: ThreadOption) =>
  `${o.name}${o.titles.length ? ` (including ${o.titles.map((t) => titleOf(o, t)).join(', ')})` : ''}${also(o.aliases)}`;

const namesOf = (o: ThreadOption) => [o.name, ...o.aliases, ...o.titles.flatMap((t) => [t.name, ...t.aliases])];

// How many of `all` have each name, as its words.
const owners = (all: ThreadOption[]) => {
  const n = new Map<string, number>();

  for (const x of all) for (const w of new Set(namesOf(x).map(words))) n.set(w, (n.get(w) ?? 0) + 1);

  return n;
};

// The names that pick an Option's comments among the thread's `all`: its own,
// less any another Option has too, which could mean either.
const ownNames = (o: ThreadOption, all: ThreadOption[], n = owners(all)) => namesOf(o).filter((name) => n.get(words(name)) === 1);

// Its rivals (naming): the other Options' names, less any its own hold. So
// one whose name holds its own ("Inside heel hook" beside "Heel hook") hides
// from it only its own mentions, as a sibling title's does (tallyOption).
const rivalsOf = (o: ThreadOption, all: ThreadOption[]) => {
  const n = owners(all);

  return telling(all.filter((x) => x !== o).flatMap((x) => ownNames(x, all, n)), ownNames(o, all, n));
};

// The names that pick a thing's comments: its own, less any that a name of
// something else holds ("twin" beside a Zoe Twin, "mount" beside Danaher's 4x4
// Mount), since a mention of the other would match it too. An Option's own
// titles don't count against it.
export const telling = (mine: string[], others: string[]): string[] => {
  const theirs = others.map(words);

  return mine.filter((n) => {
    const w = words(n);

    return !theirs.some((t) => t.includes(w));
  });
};

// A title's names with its maker's beside them, which find it where its own alone
// could be another thing's: "Money by Pink Floyd", beside "Money for Nothing".
const besideMaker = (o: ThreadOption, mine: string[]) => [o.name, ...o.aliases].flatMap((m) =>
  mine.flatMap((t) => [`${t} by ${m}`, `${t} ${m}`, `${m} ${t}`, `${m}'s ${t}`]));

// Something comments are read for: an Option, or a title under it. `name` keys
// Jev's memo, so it holds the maker for a title: two makers' courses can share
// a name. `names` pick its comments, less those that only name its `rivals`.
type Subject = { key: string; name: string; about: string; names: string[]; others: string; rivals: string[] };

// Jev's reads of the comments naming something, kept where they speak of it. A
// `group` answer is read as a reply to the post, the list its "those" points at.
async function readsOf(thread: Thread, question: string, { name, about, names, others, rivals }: Subject, group?: ReadonlySet<string>, asked?: boolean, picked?: ReadonlySet<string>): Promise<Record<string, Stance> | null> {
  const byId = new Map(thread.comments.map((c) => [c.id, c]));
  const comments = naming(thread, names, rivals, group, asked, picked);

  const stances = await optionStancesFor(question, name, about, others,
    comments.map((c) => ({ text: c.body, parent: c.parentId ? byId.get(c.parentId)?.body : group?.has(c.id) ? questionOf(thread) : undefined })));

  return stances && Object.fromEntries(comments.flatMap((c, i) => (stances[i] === 'off' ? [] : [[c.id, stances[i]!]])));
}

export const listedOf = (o: ThreadOption): ListedOption => {
  const key = keyOf(o.name);

  return { key, name: o.name, titles: o.titles.map((t) => ({ key: `${key}/${keyOf(t.name)}`, name: t.name })) };
};

// An Option, then each of its titles, as they're read among the thread's `all`.
// A title's `others` add its maker's other titles and the maker at large, so a
// reply naming a sibling ("8a here" under a Pixel 8 Pro) or speaking of the
// whole brand reads as not about it. Its siblings are its rivals, so one whose
// name holds its own ("Pepsi Max Lemon" beside "Pepsi Max") hides from it only
// that sibling's mentions, not the name. An Option's rivals are the thread's
// other Options.
const subjectsOf = (o: ThreadOption, all: ThreadOption[]): [Subject, ...Subject[]] => {
  const rest = all.filter((x) => x !== o);
  const others = rest.map((x) => x.name);
  const listed = listedOf(o);

  return [
    { key: listed.key, name: o.name, about: describeOption(o), names: ownNames(o, all), others: others.join(', '), rivals: rivalsOf(o, all) },
    ...o.titles.map((t, i) => {
      const mine = [t.name, ...t.aliases];
      const siblings = o.titles.filter((x) => x !== t);

      return {
        key: listed.titles[i]!.key, name: titleOf(o, t), about: `${titleOf(o, t)}${also(t.aliases)}`, names: [...telling(mine, rest.flatMap(namesOf)), ...besideMaker(o, mine)],
        others: [...siblings.map((x) => titleOf(o, x)), `${o.name} in general`, ...others].join(', '),
        rivals: telling(siblings.flatMap((x) => [x.name, ...x.aliases]), mine),
      };
    }),
  ];
};

// One Option's Tally among the thread's `all`, null when Jev couldn't read it
// all. A stance on one of its titles counts for the Option too (CONTEXT.md:
// Option). `group` holds the answers to the post's list as a whole
// (groupAnswersOf), `asked` the keys of the things the post asks about
// (askedOf; all of them when not given), `picked` the comments speaking of it
// in their own words (pickedOf). With `titlesOnly`, what's said of the maker is
// left unread: its titles are the rows (thingsOf).
export async function tallyOption(thread: Thread, question: string, o: ThreadOption, all: ThreadOption[] = [o], group?: ReadonlySet<string>, asked?: ReadonlySet<string>, picked?: ReadonlySet<string>, titlesOnly = false): Promise<OptionTally | null> {
  const listed = listedOf(o);

  const [own, ...titles] = await Promise.all(subjectsOf(o, all).map((s, i): ReturnType<typeof readsOf> | Record<string, Stance> =>
    titlesOnly && !i ? {} : readsOf(thread, question, s, group, !asked || asked.has(s.key), i ? undefined : picked)));

  if (!own || titles.some((r) => !r)) return null;

  const reads = Object.fromEntries([...new Set([own, ...titles].flatMap((r) => Object.keys(r!)))]
    .map((id) => [id, combine([own, ...titles].map((r) => r![id]))!]));

  return {
    key: listed.key, name: o.name, count: countOf(thread, reads), reads,
    titles: listed.titles.map((t, i) => ({ ...t, count: countOf(thread, titles[i]!), reads: titles[i]! })),
  };
}

// Where the question asks for particular things (songs, headphones) rather than
// who makes them, each title is a row of its own in its maker's place: "anything by
// Hans Zimmer" names none of them.
const thingsOf = (maker: OptionTally): OptionTally[] =>
  maker.titles.length ? maker.titles.map((t) => ({ ...t, name: thingName(maker.name, t.name), titles: [] })) : [maker];

const thingName = (maker: string, title: string) => (words(title).includes(words(maker)) ? title : `${title} – ${maker}`);

// Each title once, by name, and only the fields the schema promises: a streamed
// Option is checked by nothing until the list ends.
const distinct = <T extends { name: string }>(items: T[]) => {
  const seen = new Set<string>();

  return items.filter((i) => {
    const k = keyOf(i.name);

    return !!k && !seen.has(k) && !!seen.add(k);
  });
};

const STREAMED_OPTION = z.object({
  name: z.string().catch(''),
  aliases: STRINGS,
  titles: z.array(z.object({ name: z.string(), aliases: STRINGS }).nullable().catch(null)).catch([]),
}).catch({ name: '', aliases: [], titles: [] });

const tidy = (o: StreamedOption): ThreadOption => {
  const { name, aliases, titles } = STREAMED_OPTION.parse(o);

  return { name, aliases, titles: distinct(titles.flatMap((t) => (t ? [t] : []))) };
};

// The Options several parts of a thread listed, as one list: the same thing (by
// its name, or one the other writes it by) once, with every name and title found
// for it, and a thing listed alone in one part that another knows the maker of
// kept under that maker.
const singular = (name: string) => keyOf(name).replace(/s$/, '');

// A title less its maker's name: "Bombi Twin" is Bombi's "Twin".
const bare = (maker: ThreadOption, title: string) => [maker.name, ...maker.aliases].map(words).reduce((t, m) => (t.includes(m) && t !== m ? t.replace(m, ' ') : t), words(title));

export const mergeOptions = (listed: ThreadOption[]): ThreadOption[] => {
  const join = <T extends Title>(items: T[], oneKey: (name: string) => string, and: (kept: T, more: T) => void = () => {}) => {
    const kept: T[] = [];

    for (const item of items) {
      const names = new Set([item.name, ...item.aliases].map(oneKey));
      const same = kept.find((k) => oneKey(k.name) === oneKey(item.name)) ?? kept.find((k) => names.has(oneKey(k.name)) || k.aliases.some((a) => oneKey(a) === oneKey(item.name)));

      if (!same) {
        kept.push({ ...item });
        continue;
      }

      const known = new Set([same.name, ...same.aliases].map(keyOf));
      same.aliases = [...same.aliases, ...[item.name, ...item.aliases].filter((a) => !known.has(keyOf(a)) && !!known.add(keyOf(a)))];
      and(same, item);
    }

    return kept;
  };

  const options = join(listed.filter((o) => keyOf(o.name)), singular, (kept, more) => { kept.titles = [...kept.titles, ...more.titles]; })
    .map((o) => ({ ...o, titles: join(o.titles, (name) => singular(bare(o, name))) }));

  return options.filter((o) => {
    const names = [o.name, ...o.aliases], keys = new Set(names.map(keyOf));
    const [title, ...more] = o.titles.length ? [] : options.flatMap((x) => x.titles.filter((t) => [t.name, ...t.aliases].some((n) => keys.has(keyOf(n)))));

    if (!title || more.length) return true;
    title.aliases = [...new Set([...title.aliases, ...names])].filter((n) => n !== title.name);

    return false;
  });
};

// The Options are listed once per set of comments and prompt: the same page
// reopened lists nothing again (and Jev's reads are kept, jev_memo), a thread
// that has grown, or a reworded prompt, lists afresh. Every comment is in the
// key, counted or not: Reddit blurs its points, so one near 0 counts on one load
// and not on the next.
db.run('CREATE TABLE IF NOT EXISTS tally_options (k TEXT PRIMARY KEY, v TEXT NOT NULL, ts INTEGER NOT NULL)');

const getOptions = db.prepare<{ v: string }, [string]>('SELECT v FROM tally_options WHERE k = ?');
const putOptions = db.prepare<void, [string, string, number]>('INSERT OR REPLACE INTO tally_options (k, v, ts) VALUES (?, ?, ?)');
const LISTING = Bun.hash(optionsRequest('', []).prompt + sortOutRequest('', []).prompt).toString(36);

// The model writes a list one name at a time, which was 21 of the 29 seconds a
// thread of 85 comments took, so the comments are listed in parts side by side.
const PART_COMMENTS = 12;
const MAX_PARTS = 10;

// Runs of `items` weighing about the same, as the slowest part is the one waited for.
const partsOf = <T>(items: T[], size: number, most: number, weigh: (item: T) => number = () => 1): T[][] => {
  const n = Math.min(most, Math.ceil(items.length / size));
  const total = items.reduce((sum, item) => sum + weigh(item), 0);
  const parts: T[][] = Array.from({ length: n }, () => []);
  let before = 0;

  for (const item of items) {
    parts[Math.min(n - 1, Math.floor((n * before) / total))]!.push(item);
    before += weigh(item);
  }

  return parts.filter((part) => part.length);
};

// The merged list less what only a look at the whole of it shows (sortOutOptions);
// as it was when that call fails.
async function sortedOut(question: string, options: ThreadOption[], provider: LlmOverrides['provider']): Promise<ThreadOption[]> {
  try {
    const { same, drop } = await sortOutOptions(question, options, provider);
    // Numbered as the model read them: each Option, then its titles.
    const numbered = options.flatMap((o): { of: ThreadOption; it: Title }[] => [{ of: o, it: o }, ...o.titles.map((t) => ({ of: o, it: t }))]);
    const gone = new Set<Title>(drop.flatMap((n) => numbered[n - 1]?.it ?? []));

    for (const [first, ...rest] of same.map((set) => set.flatMap((n) => numbered[n - 1] ?? []))) {
      for (const { of, it } of rest) {
        // A title is only ever the same as another of its maker's.
        if (!first || it === first.it || gone.has(it) || gone.has(first.it) || (it === of) !== (first.it === first.of) || (it !== of && of !== first.of)) continue;
        first.it.aliases = [...first.it.aliases, it.name, ...it.aliases];

        if (it === of) first.of.titles = [...first.of.titles, ...of.titles];
        gone.add(it);
      }
    }

    return mergeOptions(options.flatMap((o) => (gone.has(o) ? [] : [{ ...o, titles: o.titles.filter((t) => !gone.has(t)) }])));
  } catch (e) {
    console.warn('[tally] sorting out failed:', e instanceof Error ? e.message : e);

    return options;
  }
}

// `onOption` has each as soon as it's written; the whole list, merged, is returned.
async function listOptionsOf(thread: Thread, question: string, { provider, reasoningEffort }: LlmOverrides, onOption: (o: ThreadOption) => void): Promise<ThreadOption[]> {
  // A question of the user's own lists apart from the post's.
  const asked = question === questionOf(thread) ? '' : `:${Bun.hash(question).toString(36)}`;
  const k = `${thread.id}:${provider ?? ''}:${LISTING}:${Bun.hash(thread.comments.map((c) => c.id).sort().join(',')).toString(36)}${asked}`;
  const hit = getOptions.get(k);

  if (hit) {
    // SAFETY: a row holds only what mergeOptions made of listOptions' answers, which its schema checked.
    const kept = JSON.parse(hit.v) as ThreadOption[];
    kept.forEach(onOption);

    return kept;
  }

  let chars = 0;
  const read = thread.comments.filter((c) => countsInTally(c) && (chars += c.body.length) <= LIST_CHARS);
  const unposted = { ...thread, title: '', text: '' };

  const listed = await Promise.all(partsOf(read, PART_COMMENTS, MAX_PARTS, (c) => c.body.length + 1).map(async (part) => {
    const listPart = () => listOptions(question, part.map((c) => c.body), (o) => onOption(tidy(o)), provider, reasoningEffort);
    const options = await listPart();
    // Now and then the model ends a list after a couple of names. Then most of
    // the part's comments name nothing on it, as in no whole list (2 parts in 265
    // did, 2027-01-02), so it's asked once more.
    const named = new Set(naming(unposted, options.flatMap(namesOf)));

    return 2 * part.filter((c) => named.has(c)).length < part.length ? [...options, ...await listPart()] : options;
  }));

  const merged = mergeOptions(listed.flat().map(tidy));
  const options = listed.length > 1 && merged.length > 1 ? await sortedOut(question, merged, provider) : merged;
  putOptions.run(k, JSON.stringify(options), Date.now());

  return options;
}

// Why each Option is rated as it is, a line each, written while Jev counts:
// from the comments that name it (the ones Jev reads), for the Options two or
// more people name. The model writes them in order, so the most-named come
// first: the top of the Tally is what's read first, and its counts aren't in
// yet to rank by. Streamed as written and kept for the same comments; a failure
// costs nothing else, since the counts are the Tally.
db.run('CREATE TABLE IF NOT EXISTS tally_reasons (k TEXT PRIMARY KEY, v TEXT NOT NULL, ts INTEGER NOT NULL)');

const getReasons = db.prepare<{ v: string }, [string]>('SELECT v FROM tally_reasons WHERE k = ?');
const putReasons = db.prepare<void, [string, string, number]>('INSERT OR REPLACE INTO tally_reasons (k, v, ts) VALUES (?, ?, ?)');
const QUOTE_CHARS = 800;
const REASONING = reasonsRequest('', [], []).prompt;

// Written for this many Options a call, the calls side by side.
const REASONS_EACH = 5;

async function reasonsOf(thread: Thread, question: string, options: ThreadOption[], { provider, reasoningEffort }: LlmOverrides, write: (e: TallyEvent) => void, asked: ReadonlySet<string>, picks: ReadonlySet<string>[], things: boolean): Promise<void> {
  const groups = options.flatMap((o, i) => {
    const [own, ...titles] = subjectsOf(o, options);

    return (things && titles.length ? titles : [own]).map((s) => ({ key: s.key, option: s.name, named: naming(thread, s.names, s.rivals, undefined, asked.has(s.key), s === own ? picks[i] : undefined) }));
  })
    .flatMap((g) => {
      const people = new Set(g.named.map(personOf)).size;

      return people >= MIN_TALLY_PEOPLE ? [{ ...g, people }] : [];
    })
    .sort((a, b) => b.people - a.people);

  if (!groups.length) return;
  // On every comment, counted or not, as in listOptionsOf.
  const k = `${thread.id}:${provider ?? ''}:${Bun.hash(JSON.stringify([REASONING, question, things, options, thread.comments.map((c) => c.body).sort()])).toString(36)}`;
  const hit = getReasons.get(k);
  // SAFETY: a row holds only what explainOptions returned: a line per key.
  const kept = hit ? JSON.parse(hit.v) as Record<string, string> : {};

  for (const [key, text] of Object.entries(kept)) write({ type: 'why', key, text });
  // A comment that counts by now can give one more Option its second person.
  const unwritten = groups.filter((g) => !(g.key in kept));

  if (!unwritten.length) return;

  const calls = partsOf(unwritten, REASONS_EACH, unwritten.length).map((part) => {
    const index = new Map<ThreadComment, number>();
    const asks = part.map(({ key, option, named }) => ({ key, option, comments: named.map((c) => index.get(c) ?? index.set(c, index.size).get(c)!) }));

    return { asks, comments: [...index.keys()].map((c) => c.body.replace(/\s+/g, ' ').slice(0, QUOTE_CHARS)) };
  });

  try {
    const reasons = await Promise.all(calls.map(({ comments, asks }) =>
      explainOptions(question, comments, asks, (key, text) => { if (text.trim()) write({ type: 'why', key, text: text.trim() }); }, provider, reasoningEffort)));

    putReasons.run(k, JSON.stringify(Object.assign({}, kept, ...reasons)), Date.now());
  } catch (e) {
    console.warn('[tally] reasons failed:', e instanceof Error ? e.message : e);
  }
}

// The questions the comments answer, offered to tally in place of the post's.
// Asked only when the user opens the question box, of the post and a sample:
// its most upvoted comments, since what they answer doesn't need every one.
// Kept for the same sample.
db.run('CREATE TABLE IF NOT EXISTS tally_questions (k TEXT PRIMARY KEY, v TEXT NOT NULL, ts INTEGER NOT NULL)');

const getQuestions = db.prepare<{ v: string }, [string]>('SELECT v FROM tally_questions WHERE k = ?');
const putQuestions = db.prepare<void, [string, string, number]>('INSERT OR REPLACE INTO tally_questions (k, v, ts) VALUES (?, ?, ?)');
const SAMPLE_COMMENTS = 40;
const SAMPLE_CHARS = 20_000;
const SUGGESTING = Bun.hash(questionsRequest('', []).prompt).toString(36);

const sampleOf = (thread: Thread) => {
  let chars = 0;

  return thread.comments.filter(countsInTally).toSorted((a, b) => b.score - a.score).slice(0, SAMPLE_COMMENTS)
    .filter((c) => (chars += c.body.length) <= SAMPLE_CHARS);
};

const sampleKey = (sample: ThreadComment[]) => Bun.hash(sample.map((c) => c.id).sort().join(',')).toString(36);

export async function questionsOf(thread: Thread, { provider, reasoningEffort }: LlmOverrides = {}): Promise<string[]> {
  const sample = sampleOf(thread);
  const k = `${thread.id}:${provider ?? ''}:${SUGGESTING}:${sampleKey(sample)}`;
  const hit = getQuestions.get(k);

  if (hit) {
    // SAFETY: a row holds only what suggestQuestions returned, which its schema checked.
    return JSON.parse(hit.v) as string[];
  }

  const questions = await suggestQuestions(questionOf(thread), sample.map((c) => c.body), provider, reasoningEffort);
  putQuestions.run(k, JSON.stringify(questions), Date.now());

  return questions;
}

// The answer to the last question in `chat`, kept for the same post and comments, so
// asking it again costs nothing on any device. Points move by the minute, so they
// don't count as a change. A question asked earlier in the chat is answered as it was
// then, and a follow-up is also looked up as if it were asked on its own. An answer
// its client left is only part of one, so it isn't kept.
db.run('CREATE TABLE IF NOT EXISTS thread_answers (k TEXT PRIMARY KEY, v TEXT NOT NULL, ts INTEGER NOT NULL)');

const getAnswer = db.prepare<{ v: string }, [string]>('SELECT v FROM thread_answers WHERE k = ?');
const putAnswer = db.prepare<void, [string, string, number]>('INSERT OR REPLACE INTO thread_answers (k, v, ts) VALUES (?, ?, ?)');
const ANSWERING = threadAskRequest({ id: '', title: '', text: '', comments: [] }, []).instructions;

export async function answerOf(thread: Thread, chat: ThreadTurn[], onText: (text: string) => void, options: AskOptions = {}): Promise<void> {
  const last = chat.at(-1)!;
  const asked = normalizeQuestion(last.question);
  const before = chat.slice(0, chat.findIndex((turn) => normalizeQuestion(turn.question) === asked));
  const read = [thread.id, thread.title, thread.text, thread.author, thread.comments.map((c) => [c.id, c.author, c.body]).sort()];
  const keyAfter = (earlier: ThreadTurn[]) => new Bun.CryptoHasher('sha256').update(JSON.stringify([options.provider, options.reasoningEffort, ANSWERING, read, earlier, asked])).digest('hex');
  const k = keyAfter(before);
  const hit = getAnswer.get(k) ?? (before.length ? getAnswer.get(keyAfter([])) : null);

  if (hit) return onText(hit.v);
  const answer = await askThread(thread, [...before, last], onText, options);

  if (answer.trim() && !options.abortSignal?.aborted) putAnswer.run(k, answer, Date.now());
}

// The question the Tally counts answers to when the user asks none: the one
// the sample answers, kept for the same post and first comments; the post's own
// when the call fails. Worded afresh, it has every comment read again, so what
// keeps it is what stays as the thread grows: not the sample, whose points (and
// so order) Reddit blurs on every load, nor every comment.
db.run('CREATE TABLE IF NOT EXISTS tally_question (k TEXT PRIMARY KEY, v TEXT NOT NULL, ts INTEGER NOT NULL)');

const getQuestion = db.prepare<{ v: string }, [string]>('SELECT v FROM tally_question WHERE k = ?');
const putQuestion = db.prepare<void, [string, string, number]>('INSERT OR REPLACE INTO tally_question (k, v, ts) VALUES (?, ?, ?)');
const PICKING = Bun.hash(questionRequest('', []).prompt).toString(36);

async function defaultQuestionOf(thread: Thread, { provider }: LlmOverrides): Promise<string> {
  // By the texts, not ids alone: an edited post, or a client sending another
  // thread's ids, picks afresh.
  const first = thread.comments.toSorted((a, b) => a.id.length - b.id.length || (a.id < b.id ? -1 : 1)).slice(0, SAMPLE_COMMENTS);
  const k = `${thread.id}:${provider ?? ''}:${PICKING}:${Bun.hash([questionOf(thread), ...first.map((c) => c.body)].join('\0')).toString(36)}`;
  const hit = getQuestion.get(k);

  if (hit) return hit.v;

  try {
    const question = (await pickQuestion(questionOf(thread), sampleOf(thread).map((c) => c.body), provider)).slice(0, MAX_QUESTION);

    if (!question) return questionOf(thread);
    putQuestion.run(k, question, Date.now());

    return question;
  } catch (e) {
    console.warn('[tally] question failed:', e instanceof Error ? e.message : e);

    return questionOf(thread);
  }
}

// The answers that give one verdict on the things a post lists, as a group
// ("none of those are bad", "all of the above"): they name none, yet speak of
// each, so they're read for every Option the post names (naming). Only
// top-level comments are asked; none count when Jev can't say.
async function groupAnswersOf(thread: Thread, question: string): Promise<ReadonlySet<string>> {
  const top = thread.comments.filter((c) => !c.parentId && countsInTally(c));
  const says = await groupAnswersFor(question, top.map((c) => c.body));

  return new Set(says ? top.filter((_, i) => says[i]).map((c) => c.id) : []);
}

// The keys of the Options and titles that the post names to ask about. The
// post lends its subject to the answers under it (naming) only when it asks
// about it: one it names as background ("Rewe's are the worst, where else?")
// lends nothing. Asked of Jev only for those the post names; none when Jev
// can't say.
async function askedOf(question: string, post: string, options: ThreadOption[]): Promise<ReadonlySet<string>> {
  const named = options.flatMap((o) => {
    const listed = listedOf(o);

    return [
      ...(sayer(needles(namesOf(o)))(post) ? [{ key: listed.key, about: describeOption(o) }] : []),
      ...o.titles.flatMap((t, i) => (sayer(needles([t.name, ...t.aliases]))(post) ? [{ key: listed.titles[i]!.key, about: `${titleOf(o, t)}${also(t.aliases)}` }] : [])),
    ];
  });

  const says = await askedAboutFor(question, named.map((n) => n.about));

  return new Set(says ? named.flatMap((n, i) => (says[i] ? [n.key] : [])) : []);
}

// For each Option, the comments speaking of it where the answers put it in
// their own words rather than name it ("make them at home": "they're so easy to
// make", a recipe link), which a search for its names misses: Jev says whether
// it's one, then which comments speak of it. None when Jev can't say, nor for a maker
// whose titles are the rows.
async function pickedOf(thread: Thread, question: string, options: ThreadOption[], things: boolean): Promise<ReadonlySet<string>[]> {
  const counted = thread.comments.filter(countsInTally);
  const texts = counted.map((c) => words(c.body));

  const mentions = options.map((o) => {
    const names = sayer(needles(namesOf(o)));

    return counted[texts.findIndex(names)]?.body ?? '';
  });

  const described = await describedFor(question, options.map(describeOption), mentions);

  return Promise.all(options.map(async (o, i) => {
    if (!described?.[i] || (things && o.titles.length)) return new Set<string>();
    const says = await putsForwardFor(question, o.name, describeOption(o), counted.map((c) => c.body));

    return new Set(says ? counted.filter((_, j) => says[j]).map((c) => c.id) : []);
  }));
}

// The whole Tally as a stream: each Option as soon as the model names it, then
// each count once Jev has read it, and alongside, why each is rated as it is.
// Counting waits for the whole list, since a name only picks comments once it's
// known no other Option shares it. Throws when Jev couldn't read every comment,
// after streaming what it could. `tallyQuestion`: one the user asks of the
// Thread in place of the one the answers answer (defaultQuestionOf), which is
// sent first; the post still holds what its answers answer (its list, what it
// asks about). `rowsBy`: what gets a row, the particular things named or their
// makers; by default, whichever the question asks for.
export async function tallyThread(thread: Thread, write: (e: TallyEvent) => void, overrides: LlmOverrides = {}, tallyQuestion?: string, rowsBy?: 'thing' | 'maker'): Promise<void> {
  const own = questionOf(thread);
  const typed = tallyQuestion?.trim().slice(0, MAX_QUESTION);

  const [asks, things] = await Promise.all([
    typed || defaultQuestionOf(thread, overrides),
    rowsBy ? rowsBy === 'thing' : asksForThingsFor(typed || own),
  ]);

  write({ type: 'question', question: asks === own ? thread.title.trim() : asks });
  // The picked question keeps the post beside it: its body holds what the
  // answers answer (a list, the limits it sets). A question of the user's own
  // stands alone.
  const question = typed || asks === own ? asks : `${asks}\n\nAsked of this post:\n${own}`;
  const rows = new Map<string, ListedOption>();

  const list = (row: ListedOption) => {
    if (!row.key || rows.has(row.key)) return;
    rows.set(row.key, row);
    write({ type: 'listed', option: row });
  };

  const options = await listOptionsOf(thread, question, overrides, (o) => {
    const listed = listedOf(o);

    if (things && o.titles.length) for (const t of listed.titles) list({ key: t.key, name: thingName(o.name, t.name), titles: [] });
    else list(listed);
  });

  const post = postOf(thread);

  const [answers, asked, picks] = await Promise.all([
    // Asked once the post names two Options.
    options.filter((o) => sayer(needles(namesOf(o)))(post)).length >= 2 ? groupAnswersOf(thread, own) : undefined,
    askedOf(own, post, options),
    pickedOf(thread, question, options, things),
  ]);

  const counted = new Set<string>();

  const [tallies] = await Promise.all([
    Promise.all(options.map(async (o, i) => {
      const t = await tallyOption(thread, question, o, options, answers, asked, picks[i], things && o.titles.length > 0);

      for (const row of t ? (things ? thingsOf(t) : [t]) : []) {
        list({ key: row.key, name: row.name, titles: row.titles.map(({ key, name }) => ({ key, name })) });
        counted.add(row.key);
        write({ type: 'option', option: row });
      }

      return t;
    })),
    reasonsOf(thread, question, options, overrides, write, asked, picks, things),
  ]);

  if (tallies.some((t) => !t)) throw new Error("Couldn't read every comment right now — try again");

  // One listed in a part of the thread that turned out to be another's other name.
  for (const row of rows.values()) if (!counted.has(row.key)) write({ type: 'option', option: { ...row, titles: [], reads: {}, count: countOf(thread, {}) } });
  write({ type: 'done' });
}
