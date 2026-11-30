import { addCommas, el, npsColor } from './utils';

// The recent ratio and the adjusted Score live in ./recency — one polarity rule,
// one unit, and null (not 0) for "no evidence". This module only renders them.

// The retail PDP "score island": a daylight-paper card embedded into the host page.
// Sites compose it — shell + gauge + their own sections (variation card, topics,
// summarize widget) — and inject it via setupSpaInjector. The `.ars-*` styling
// ships in styles/amazon-product.css, registered per-site in the manifest.

export interface IslandScore {
  score: number;
  nps: number;
  total: number;
}

// The bare wrapper: the gauge leads it, no label above. The caller appends the
// gauge and its own sections, then inserts it at its anchor.
export const createIslandShell = (): HTMLElement => {
  const wrapper = document.createElement('div');
  wrapper.className = 'ars-wrapper';
  bindIslandKey();

  return wrapper;
};

// `[` brings the island into view. On window in the bubble phase, so a grid's
// `[` (cycleBestRatios on document, which preventDefaults) wins on pages with both.
let islandKeyBound = false;

const bindIslandKey = () => {
  if (islandKeyBound) return;
  islandKeyBound = true;
  window.addEventListener('keydown', (e) => {
    if (e.key !== '[' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target;

    if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    const island = document.querySelector('.ars-wrapper');

    if (!island) return;
    e.preventDefault();
    island.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
};

// Within this many points the newest reviews say what all of them do — closer
// than a ~100-review sample can tell apart.
const STEADY_POINTS = 5;

// The headline gauge — a "% positive on this item" bar tinted by sentiment — and
// the truescore / item-reviews stats row beneath it. Returned as [gauge, stats]
// for the caller to append into the island. Given the newest reviews' ratio, the
// same gauge carries the trend rather than stacking a second bar: "steady
// recently" while the two agree, else the recent percent and a tick where it lands.
export const buildGauge = ({ score, nps, total }: IslandScore, recent?: number | null): [HTMLElement, HTMLElement] => {
  const gauge = document.createElement('div');
  gauge.className = 'ars-gauge';
  gauge.style.cursor = 'default';
  gauge.innerHTML = `
    <div class="ars-gauge-label"><span class="ars-gauge-pct"></span> positive on this item</div>
    <div class="ars-gauge-track"><div class="ars-gauge-fill"></div></div>
  `; // safe: no user content in template
  const tone = npsColor(nps);
  // SAFETY: the template above renders the percent as a <span>.
  const pct = gauge.querySelector('.ars-gauge-pct') as HTMLElement;
  pct.textContent = `${Math.round(nps)}%`;
  pct.style.color = tone;
  // SAFETY: the template above renders the fill as a <div>.
  const fill = gauge.querySelector('.ars-gauge-fill') as HTMLElement;
  fill.style.cssText = `width:100%;background:${tone};transform:scaleX(${Math.max(0, nps) / 100})`;

  if (recent != null) {
    const recentPct = Math.round(recent * 100);
    const trend = el('span', 'ars-gauge-trend', 'steady recently');
    trend.title = `${recentPct}% positive in the newest reviews`;

    if (Math.abs(recentPct - Math.round(nps)) >= STEADY_POINTS) {
      const val = el('span', 'ars-gauge-trend-pct', `${recentPct}%`);
      val.style.color = npsColor(recentPct);
      trend.replaceChildren(val, ' recently');
      const tick = el('i', 'ars-gauge-tick');
      tick.style.left = `${Math.max(0, Math.min(100, recentPct))}%`;
      gauge.appendChild(tick);
    }

    gauge.querySelector('.ars-gauge-label')!.appendChild(trend);
  }

  const stats = document.createElement('div');
  stats.className = 'ars-stats';
  stats.innerHTML = `
    <div class="ars-stat"><span class="ars-stat-val"></span><span class="ars-stat-lbl">truescore</span></div>
    <div class="ars-stat-div"></div>
    <div class="ars-stat"><span class="ars-stat-val"></span><span class="ars-stat-lbl">item reviews</span></div>
  `; // safe: no user content in template
  const [scoreEl, totalEl] = stats.querySelectorAll('.ars-stat-val');
  scoreEl.textContent = addCommas(score);
  totalEl.textContent = addCommas(total);

  return [gauge, stats];
};

// The "% recent positive" bar. With a ratio it renders complete; without one it
// renders a scanning placeholder for fillRecentGauge to finish — or remove —
// once the newest reviews arrive.
export const buildRecentGauge = (ratio?: number): HTMLElement => {
  const gauge = document.createElement('div');
  gauge.className = 'ars-gauge';
  gauge.style.cursor = 'default';
  gauge.innerHTML = `
    <div class="ars-gauge-label"><span class="ars-gauge-pct">—</span> <span class="ars-gauge-when">recent</span> positive <span class="ars-scan-spinner"></span></div>
    <div class="ars-gauge-track"><div class="ars-gauge-fill" style="transform:scaleX(0)"></div></div>
  `; // safe: no user content in template

  if (ratio !== undefined) fillRecentGauge(gauge, ratio);

  return gauge;
};

// Completes a recent gauge: paints the ratio, or removes the whole gauge when
// the newest reviews never arrived. A gauge that was already on screen fades
// its spinner out; one still detached just drops it.
export const fillRecentGauge = (gauge: HTMLElement, ratio: number | null): void => {
  const spinner = gauge.querySelector('.ars-scan-spinner');

  if (spinner) {
    if (gauge.isConnected) {
      spinner.classList.add('ars-scan-done');
      spinner.addEventListener('animationend', () => spinner.remove(), { once: true });
    } else {
      spinner.remove();
    }
  }

  if (ratio == null) return gauge.remove();
  const pct = Math.round(ratio * 100);
  const tone = npsColor(pct);
  // SAFETY: the gauge comes from buildRecentGauge, whose template renders the percent as a <span>.
  const pctEl = gauge.querySelector('.ars-gauge-pct') as HTMLElement;
  pctEl.textContent = `${pct}%`;
  pctEl.style.color = tone;
  // SAFETY: buildRecentGauge's template renders the fill as a <div>.
  const fill = gauge.querySelector('.ars-gauge-fill') as HTMLElement;
  fill.style.background = tone;
  fill.style.transform = `scaleX(${Math.max(0, Math.min(1, ratio))})`;
};

// One value-over-microlabel cell appended to an .ars-stats row, preceded by the
// hairline divider whenever the row already holds a cell.
export const appendStat = (row: HTMLElement, value: string, label: string, color?: string): void => {
  const stat = el('div', 'ars-stat');
  const val = el('span', 'ars-stat-val', value);

  if (color) val.style.color = color;
  stat.append(val, el('span', 'ars-stat-lbl', label));

  if (row.children.length) row.appendChild(el('div', 'ars-stat-div'));
  row.appendChild(stat);
};
