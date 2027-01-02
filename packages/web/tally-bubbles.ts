import type { Stance } from '@truescore/gmaps-shared';
import { resultNode as node } from './shared-dom';

// A Tally drawn as its comments: one bubble each, its area the comment's upvotes.
export type Mark = { id: string; score: number; stance?: Stance };

type Placed = Mark & { x: number; y: number; r: number };

const SVG = 'http://www.w3.org/2000/svg';
const ANGLES = 40;
const GAP = 0.06;

// However many bubbles land, they take as long as this many.
const LANDING = 30;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG, tag);

  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));

  return element;
}

const ICONS = {
  people: 'M8 8a2.75 2.75 0 1 0 0-5.5A2.75 2.75 0 0 0 8 8ZM2.75 13.5c.5-2.6 2.6-4 5.25-4s4.75 1.4 5.25 4',
  upvotes: 'M8 2.5 13 8h-2.75v5.5h-4.5V8H3L8 2.5Z',
  send: 'M8 13V3M3.5 7.5 8 3l4.5 4.5',
};

export function icon(name: keyof typeof ICONS) {
  const drawing = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', class: 'tally-icon' });
  drawing.append(svg('path', { d: ICONS[name] }));

  return drawing;
}

// Each bubble, largest first, goes where it touches another nearest the middle.
// `aspect` is how much wider than tall the cloud spreads.
function pack(marks: Mark[], floor: number, aspect: number): Placed[] {
  const placed: Placed[] = [];
  const free = (x: number, y: number, r: number) => placed.every((p) => (p.x - x) ** 2 + (p.y - y) ** 2 >= ((p.r + r) * (1 + GAP) - 1e-6) ** 2);

  // Bubbles with room beside them. One with none for the smallest size never has any again.
  const edge = new Set<Placed>();

  for (const mark of marks.toSorted((a, b) => b.score - a.score)) {
    const r = Math.max(Math.sqrt(Math.max(mark.score, 0)), floor);
    let best = { x: 0, y: 0, far: placed.length ? Infinity : 0 };

    for (const p of edge) {
      let room = r > floor;

      for (let step = 0; step < ANGLES; step++) {
        const angle = (step / ANGLES) * 2 * Math.PI;
        const x = p.x + Math.cos(angle) * (p.r + r) * (1 + GAP), y = p.y + Math.sin(angle) * (p.r + r) * (1 + GAP);
        const far = Math.hypot(x / aspect, y);

        // Farther than the best so far: not worth checking, so it may have room.
        if (far >= best.far) room = true;
        else if (free(x, y, r)) {
          best = { x, y, far };
          room = true;
        }
      }

      if (!room) edge.delete(p);
    }

    const added = { ...mark, x: best.x, y: best.y, r };
    placed.push(added);
    edge.add(added);
  }

  return placed;
}

// Clouds drawn side by side at one scale, so their bubbles compare.
export function clouds(groups: Mark[][], aspect: number): SVGSVGElement[] {
  const top = Math.sqrt(Math.max(1, ...groups.flat().map((mark) => mark.score)));
  const packed = groups.map((marks) => pack(marks, top * 0.11, aspect));

  const boxes = packed.map((placed) => {
    const left = Math.min(...placed.map((p) => p.x - p.r)), right = Math.max(...placed.map((p) => p.x + p.r));
    const above = Math.min(...placed.map((p) => p.y - p.r)), below = Math.max(...placed.map((p) => p.y + p.r));

    return { x: (left + right) / 2, y: (above + below) / 2, half: Math.max((right - left) / 2 / aspect, (below - above) / 2) };
  });

  const half = Math.max(...boxes.map((box) => box.half)) * 1.02;

  return packed.map((placed, index) => {
    const { x, y } = boxes[index]!;
    const drawing = svg('svg', { viewBox: `${x - half * aspect} ${y - half} ${half * aspect * 2} ${half * 2}`, class: 'tally-cloud', 'aria-hidden': 'true' });

    placed.forEach((p, order) => {
      const circle = svg('circle', { cx: p.x, cy: p.y, r: p.r, class: `tally-${p.stance ?? 'unread'}` });
      circle.dataset.comment = p.id;
      circle.style.setProperty('--order', String(order * Math.min(1, LANDING / placed.length)));
      drawing.append(circle);
    });

    return drawing;
  });
}

const LARGEST = 13;
const SMALLEST = 3;
const ORDER: Record<Stance, number> = { praise: 0, mixed: 1, complain: 2, off: 3 };

// Bubbles small enough to sit in a row. A thread's two biggest comments can dwarf
// the rest, so its third sets the scale and those past it stop at the largest size.
export function rowScale(scores: number[]) {
  const third = scores.toSorted((a, b) => b - a)[2] ?? 1;
  const unit = Math.min(4.5, LARGEST / Math.sqrt(Math.max(third, 1)));

  return (score: number) => Math.min(LARGEST + 1, Math.max(SMALLEST, Math.sqrt(Math.max(score, 0)) * unit));
}

export function bubble(mark: Mark, scale: ReturnType<typeof rowScale>) {
  const dot = node('span', '', `tally-bubble tally-${mark.stance}`);
  dot.style.setProperty('--size', `${Math.round(scale(mark.score)) * 2}px`);

  return dot;
}

export function strip(marks: Mark[], scale: ReturnType<typeof rowScale>) {
  const row = node('span', '', 'tally-strip');
  row.setAttribute('aria-hidden', 'true');
  row.append(...marks.toSorted((a, b) => ORDER[a.stance ?? 'off'] - ORDER[b.stance ?? 'off'] || b.score - a.score).map((mark) => bubble(mark, scale)));

  return row;
}
