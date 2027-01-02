// The topic row both clients draw: Google's topic chips and the summary's
// standouts in one row, a standout naming a topic pooled into it, ranked once
// everything is in. Each client builds its own chips; the pooling, the order and
// the motion between renders are the same, so they live here.
import { isTrusted, mergeByReviewId, sortChipsByImpact, statsForReviews, type ChipLike, type Review } from './index';
import { countStances, opinionsOf, type Stance, type StanceCounts } from './stance';

export type ChipState = 'loading' | 'done' | 'error';

// A standout's names: its item, and the other names reviewers write for it
// (Summary.aliases). Its search looks for each, and a topic going by any of them
// pools into it.
export const standoutNames = (item: string, aliases?: Record<string, string[]>): string[] => [item, ...(aliases?.[item] ?? [])];

// A topic and a standout naming the same thing, pooled: both review sets, each
// review once, with Jev's reads of both (asked the same question, so nothing is
// read again) — unread unless both were read.
type Reads = { reviews?: Review[]; stances?: Record<string, Stance> };

export const pooledReads = (a: Reads, b: Reads) => {
  const reviews = mergeByReviewId(a.reviews ?? [], b.reviews ?? []);
  const stances = a.stances && b.stances ? { ...b.stances, ...a.stances } : undefined;
  const readable = reviews.filter((r) => isTrusted(r.reviewerReviewCount) && r.text.trim().length > 1).length;

  return {
    reviews,
    stances,
    stance: stances && countStances(Object.values(stances)),
    of: stances && readable > Object.keys(stances).length ? readable : undefined,
    score: statsForReviews(reviews),
    count: reviews.length,
  };
};

// The row's order. While anything is still loading it keeps the order it had
// (`prev`, by key), so nothing moves under a thumb; newcomers join at the end,
// ranked among themselves. Once everything is in it sorts once. Ranked: the
// chips Jev has read by the net they show (praise − complaints), then by share;
// then the unread, by star share against the place's own score — a different
// measure, so never interleaved; then any that failed, then any still loading.
export type RowChip = ChipLike & { key: string; state: ChipState; stance?: StanceCounts };

export const chipRowOrder = <T extends RowChip>(chips: T[], prev: string[], settled: boolean, overallPct: number): T[] => {
  const rank = (cs: T[]) => {
    const done = cs.filter((c) => c.state === 'done');

    const read = done.flatMap((c) => (c.stance ? [{ c, o: opinionsOf(c.stance) }] : []))
      .sort((a, b) => (b.o.net - a.o.net) || (b.o.share - a.o.share))
      .map((r) => r.c);

    return [
      ...read,
      ...sortChipsByImpact(done.filter((c) => !c.stance), overallPct),
      ...cs.filter((c) => c.state === 'error'),
      ...cs.filter((c) => c.state === 'loading'),
    ];
  };

  if (settled) return rank(chips);
  const byKey = new Map(chips.map((c) => [c.key, c]));

  return [...prev.flatMap((k) => byKey.get(k) ?? []), ...rank(chips.filter((c) => !prev.includes(c.key)))];
};

// Puts `nodes` in `list` in order, leaving those already in place alone: a node
// taken out and put back mid-press loses the click.
export const syncNodes = (list: HTMLElement, nodes: Node[]) => {
  nodes.forEach((n, i) => { if (list.childNodes[i] !== n) list.insertBefore(n, list.childNodes[i] ?? null); });

  while (list.childNodes.length > nodes.length) list.lastChild!.remove();
};

// Swap a row's chips. One that moved glides from where it was, and one new to a
// row already on screen rises in, staggered, so chips landing late slot in rather
// than pop. One re-rendered mid-entrance carries on from where it was. Nothing
// animates on the row's first paint; with reduced motion nothing moves and
// newcomers only fade. `tail` follows the chips (a note) and never animates.
type ChipPlace = { rect: DOMRect; opacity: number };

const placeOf = (c: HTMLElement): ChipPlace => ({ rect: c.getBoundingClientRect(), opacity: Number(getComputedStyle(c).opacity) });

// The design system's one ease-out (DESIGN.md), as both clients' CSS spells it.
const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';

export const replaceChips = (list: HTMLElement, chips: { key: string; el: HTMLElement }[], tail: Node[] = []) => {
  const before = new Map([...list.querySelectorAll<HTMLElement>('[data-key]')].map((c) => [c.dataset.key!, placeOf(c)]));

  for (const c of chips) c.el.dataset.key = c.key;
  syncNodes(list, [...chips.map((c) => c.el), ...tail]);

  if (!before.size) return;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Each lands on its own opacity: a disabled chip re-rendered disabled doesn't flash.
  const placed = chips.map((c) => ({ el: c.el, was: before.get(c.key), is: placeOf(c.el) }));
  let arriving = 0;

  for (const { el, was, is } of placed) {
    if (!was) {
      el.animate(still ? [{ opacity: 0 }, { opacity: is.opacity }] : [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: is.opacity, transform: 'none' }],
        { duration: 300, delay: 50 * arriving++, easing: EASE, fill: 'backwards' });
      continue;
    }

    const dx = still ? 0 : was.rect.left - is.rect.left;
    const dy = still ? 0 : was.rect.top - is.rect.top;

    if (dx || dy || was.opacity !== is.opacity) {
      el.animate([{ transform: `translate(${dx}px, ${dy}px)`, opacity: was.opacity }, { transform: 'none', opacity: is.opacity }], { duration: 250, easing: EASE });
    }
  }
};
