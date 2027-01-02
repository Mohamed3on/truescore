import { countsInTally, plainComment, QUOTE_CHARS, rankTally, speakersOf, streamNdjson, syncNodes, tallyLeads, tallySides, type OptionTally, type TallyCount, type TallyEvent, type TallyLevel, type TallyView, type Thread, type ThreadAskEvent, type ThreadTurn, type TitleTally } from '@truescore/gmaps-shared';
import { z } from 'zod';
import { counted, numberLabel, resultButton, resultNode as node } from './shared-dom';
import { renderMarkdown } from './markdown';
import { bubble, clouds, icon, rowScale, strip, type Mark } from './tally-bubbles';

const historySchema = z.array(z.object({ question: z.string(), answer: z.string().optional() })).catch([]);

function threadHistory(key: string) {
  let turns: ThreadTurn[] = [];

  try {
    turns = historySchema.parse(JSON.parse(localStorage.getItem(key) ?? '[]'));
  } catch { /* Storage may be disabled. */ }

  return {
    turns,
    save: (turn: ThreadTurn) => {
      const updated = [...turns.filter((entry) => entry.question !== turn.question), turn].slice(-10);
      turns.splice(0, turns.length, ...updated);

      try { localStorage.setItem(key, JSON.stringify(turns)); } catch { /* Keep the current session usable. */ }
    },
  };
}

function segments<T extends string>(label: string, choices: [T, string, SVGElement?][], select: (value: T) => void) {
  const group = node('fieldset', '', 'tally-segments');
  const options = node('div', '', 'tally-segment-options');
  group.append(node('legend', label, 'visually-hidden'), options);

  for (const [value, text, drawing] of choices) {
    const row = node('label');
    const radio = node('input');
    radio.type = 'radio';
    radio.name = label;
    radio.value = value;
    radio.checked = value === choices[0]?.[0];
    radio.addEventListener('change', () => select(value));
    const face = node('span', text);

    if (drawing) face.prepend(drawing);
    row.append(radio, face);
    options.append(row);
  }

  return group;
}

function commentLink(url: string, id: string, text: string) {
  const entry = node('a', text);
  const target = new URL(url);
  const postPath = target.pathname.endsWith('/') ? target.pathname.slice(0, -1) : target.pathname;
  target.pathname = `${postPath}/_/${encodeURIComponent(id)}/`;
  target.search = '';
  entry.href = target.href;
  entry.target = '_blank';
  entry.rel = 'noopener noreferrer';

  return entry;
}

function renderAnswer(box: HTMLElement, answer: string, byId: ReadonlyMap<string, Thread['comments'][number]>, url: string) {
  renderMarkdown(box, answer);
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  const cited = new Map<string, number>();
  const nodes: Text[] = [];

  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (text instanceof Text && !text.parentElement?.closest('a, code')) nodes.push(text);
  }

  for (const text of nodes) {
    const refs = [...text.data.matchAll(/\[([a-z0-9]+(?:,\s*[a-z0-9]+)*)\]/gi)];

    if (!refs.length) continue;
    const fragment = document.createDocumentFragment();
    let from = 0;

    for (const ref of refs) {
      const ids = ref[1]!.split(/,\s*/).filter((id) => byId.has(id));

      if (!ids.length) continue;
      fragment.append(text.data.slice(from, ref.index));

      for (const id of ids) {
        const number = cited.get(id) ?? cited.size + 1;
        cited.set(id, number);
        const link = commentLink(url, id, `[${number}]`);
        link.setAttribute('aria-label', `Reddit comment ${number} by u/${byId.get(id)?.author}`);
        link.className = 'tally-cite';
        fragment.append(link);
      }

      from = ref.index + ref[0].length;
    }

    fragment.append(text.data.slice(from));
    text.replaceWith(fragment);
  }
}

function mountAsk(root: HTMLElement, thread: Thread, url: string, byId: ReadonlyMap<string, Thread['comments'][number]>, signal: AbortSignal) {
  // Stuck to the foot of the screen; the answers open over the list, which stays where it was.
  const dock = node('section', '', 'tally-dock');
  const toggle = node('button', '', 'tally-answers-toggle');
  toggle.type = 'button';
  const answers = node('div', '', 'tally-answers');
  const form = node('form', '', 'shared-form');
  const input = node('input');
  input.placeholder = 'Ask the thread…';
  input.setAttribute('aria-label', 'Ask a question about this thread');
  input.enterKeyHint = 'send';
  input.maxLength = 3000;
  input.required = true;
  const send = resultButton('', 'submit');
  send.classList.add('tally-send');
  send.setAttribute('aria-label', 'Ask');
  send.append(icon('send'));
  const log = node('div', '', 'tally-chat');
  const status = node('p', '', 'shared-meta');
  status.setAttribute('role', 'status');
  const history = threadHistory(`truescore:thread:${thread.id}:answers`);
  form.append(input, send);
  answers.append(log, status);
  dock.append(toggle, answers, form);
  root.append(dock);

  const show = (shown: boolean) => {
    answers.hidden = !shown;
    toggle.hidden = !shown && !log.children.length;
    toggle.textContent = shown ? 'Close answers' : counted(log.children.length, 'answer');
    toggle.setAttribute('aria-expanded', String(shown));
  };

  const turn = (question: string, answer = '') => {
    const article = node('article');
    const box = node('div', '', 'tally-answer');
    article.append(node('h3', question), box);
    renderAnswer(box, answer, byId, url);
    log.append(article);

    return box;
  };

  history.turns.forEach(({ question, answer }) => turn(question, answer));
  show(false);
  toggle.addEventListener('click', () => show(Boolean(answers.hidden)));
  dock.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || answers.hidden) return;
    show(false);
    input.focus();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const question = input.value.trim();

    if (!question || send.disabled) return;
    send.disabled = true;
    input.value = '';
    status.textContent = 'Reading the thread…';
    const box = turn(question);
    show(true);
    answers.scrollTop = answers.scrollHeight;

    // A phone's keyboard would cover the answer.
    if (matchMedia('(pointer: coarse)').matches) input.blur();
    let answer = '';

    try {
      const chat = [...history.turns, { question }];

      for await (const event of streamNdjson<ThreadAskEvent>('/api/thread-ask', { thread, chat }, signal)) {
        if (event.type === 'text') {
          answer += event.text;
          renderAnswer(box, answer, byId, url);
        }

        if (event.type === 'done') {
          history.save({ question, answer });
          status.textContent = '';

          return;
        }
      }

      throw new Error('The answer was interrupted. Try again.');
    } catch (error) {
      if (!signal.aborted) {
        box.parentElement?.remove();
        show(true);
        status.textContent = error instanceof Error ? error.message : String(error);
        input.value = question;
      }
    } finally {
      send.disabled = false;
    }
  });
}

const RECEIPTS_SHOWN = 3;

// The comments drawn while a Tally is read: the most upvoted, enough to fill the stage.
const READING_SHOWN = 70;

const SIDES = { praise: 'For', complain: 'Against', mixed: 'Mixed', off: 'Off topic' };

export function mountTally(root: HTMLElement, thread: Thread, url: string, signal: AbortSignal) {
  const counting = thread.comments.filter(countsInTally);
  const eligible = counting.length;
  const scale = rowScale(counting.map((comment) => comment.score));
  const byId = new Map(thread.comments.map((comment) => [comment.id, comment]));
  const options = new Map<string, OptionTally>();
  const reasons = new Map<string, string>();
  const pending = new Map<string, string>();
  const open = new Set<string>();
  const drawn = new Map<string, { state: string; item: HTMLElement }>();
  let view: TallyView = 'people';
  let level: TallyLevel = 'makers';
  let defaultQuestion = thread.title;
  let activeQuestion = '';
  let running = true;
  let settled = false;
  let hasProducts = false;
  let drawFrame: number | undefined;

  // The winner whose comments are open under the stage, and what the stage was drawn from.
  let openLead: string | undefined;
  let staged = '';
  const bar = node('div', '', 'tally-bar');
  const status = node('p', `Reading ${counted(eligible, 'comment')}…`, 'shared-meta tally-status');
  status.setAttribute('role', 'status');
  const retry = resultButton('Try again');
  retry.hidden = true;
  const edit = node('button', 'Change question', 'tally-text-button');
  edit.type = 'button';
  bar.append(status, edit);

  const asked = node('p', '', 'tally-asked');
  const editor = node('div', '', 'tally-editor');
  editor.id = 'tally-editor';
  edit.setAttribute('aria-controls', editor.id);

  const showEditor = (shown: boolean) => {
    editor.hidden = !shown;
    edit.setAttribute('aria-expanded', String(shown));
  };

  showEditor(false);
  edit.addEventListener('click', () => showEditor(Boolean(editor.hidden)));
  const answering = node('p', '', 'shared-meta');
  const form = node('form', '', 'shared-form');
  const input = node('input');
  input.setAttribute('aria-label', 'Question to tally');
  input.setAttribute('list', 'tally-recent-questions');
  input.maxLength = 3000;
  const recent = node('datalist');
  recent.id = 'tally-recent-questions';
  const questions = threadHistory(`truescore:thread:${thread.id}:questions`);

  const updateRecent = () => recent.replaceChildren(...questions.turns.toReversed().map((entry) => {
    const option = node('option');
    option.value = entry.question;

    return option;
  }));

  updateRecent();
  const submit = resultButton('Tally', 'submit');
  const suggestions = node('div', '', 'tally-suggestions');
  const suggest = resultButton('Suggest questions');
  const reset = resultButton('Use the original question');
  reset.hidden = true;
  form.append(input, recent, submit);
  editor.append(answering, form, suggest, reset, suggestions);

  const showQuestion = (text: string) => {
    answering.textContent = text && `Counting answers to: ${text}`;
    asked.textContent = activeQuestion;
  };

  const head = node('div', '', 'tally-head');
  const heading = node('span', 'Options');
  const products = segments<TallyLevel>('Show', [['makers', 'Makers'], ['products', 'Products']], (value) => { level = value; redraw(); });
  products.hidden = true;
  const sort = segments<TallyView>('Rank by', [['people', 'People', icon('people')], ['upvotes', 'Upvotes', icon('upvotes')]], (value) => { view = value; redraw(); });
  sort.classList.add('tally-sort');
  head.append(heading, products, sort);
  const stage = node('div', '', 'tally-stage');
  const leadDetails = node('div', '', 'tally-row-details tally-lead-details');
  leadDetails.id = 'tally-lead-details';
  leadDetails.hidden = true;
  const legend = node('p', '', 'tally-legend');
  legend.append(...(['praise', 'complain', 'mixed'] as const).map((stance) => {
    const key = node('span', SIDES[stance]);
    key.prepend(node('i', '', `tally-bubble tally-${stance}`));

    return key;
  }), 'Comments, sized by upvotes');
  const list = node('ol', '', 'tally-list');
  const once = node('details', '', 'shared-disclosure tally-once');
  const countOnce = node('summary');
  const onceList = node('ol', '', 'tally-list');
  once.append(countOnce, onceList);
  once.hidden = true;
  const home = node('a', 'Check another link', 'tally-home');
  home.href = '/';
  root.append(bar, asked, editor, retry, stage, leadDetails, legend, head, list, once, home);

  if (thread.comments.length) mountAsk(root, thread, url, byId, signal);

  const receipts = (row: TitleTally) => {
    const comments = node('ul', '', 'tally-receipts');

    const entries = Object.entries(row.reads).flatMap(([id, stance]) => {
      const comment = byId.get(id);

      return comment ? [{ comment, stance }] : [];
    }).sort((a, b) => Number(a.stance === 'mixed') - Number(b.stance === 'mixed') || b.comment.score - a.comment.score);

    const items = entries.map(({ comment, stance }) => {
      const item = node('li');
      const link = commentLink(url, comment.id, '');
      link.append(node('span', SIDES[stance], `tally-stance tally-${stance}`), `${counted(comment.score, 'upvote')} · u/${comment.author}`);
      const text = plainComment(comment.body);
      const quote = node('div', text, 'tally-quote');
      item.append(bubble({ id: comment.id, score: comment.score, stance }, scale), link, quote);

      if (text.length > QUOTE_CHARS) {
        quote.textContent = `${text.slice(0, QUOTE_CHARS)}…`;
        const more = node('button', 'Show full comment', 'tally-text-button');
        more.type = 'button';
        more.addEventListener('click', () => {
          renderMarkdown(quote, comment.body);
          more.remove();
        });
        item.append(more);
      }

      return item;
    });

    comments.append(...items.slice(0, RECEIPTS_SHOWN));

    if (items.length <= RECEIPTS_SHOWN) return [comments];
    const all = node('button', `Show all ${counted(items.length, 'comment')}`, 'tally-text-button');
    all.type = 'button';
    all.addEventListener('click', () => {
      comments.append(...items.slice(RECEIPTS_SHOWN));
      all.remove();
    });

    return [comments, all];
  };

  const netFigure = (count: TallyCount, by: TallyView, main: boolean) => {
    const [forCount, againstCount] = tallySides(count, by);
    const net = forCount - againstCount;
    const figure = node('span', '', `tally-net${main ? ' tally-net-main' : ''}${net < 0 ? ' tally-below' : ''}`);
    figure.append(icon(by), `${net > 0 ? '+' : net < 0 ? '−' : ''}${numberLabel(Math.abs(net))}`, node('span', ` ${by}`, 'visually-hidden'));

    return figure;
  };

  // Both nets, the one it leads or is ranked by larger.
  const figures = (count: TallyCount, main: TallyView[]) => {
    const box = node('span', '', 'tally-figures');
    const order = (['people', 'upvotes'] as const).toSorted((a, b) => Number(main.includes(b)) - Number(main.includes(a)));
    box.append(...order.map((by) => netFigure(count, by, main.includes(by))));

    return box;
  };

  const marksOf = (reads: TitleTally['reads']) => Object.entries(reads).flatMap(([id, stance]): Mark[] => {
    const comment = byId.get(id);

    return comment && stance !== 'off' ? [{ id, score: comment.score, stance }] : [];
  });

  // How the people who spoke of it split.
  const splitBar = ({ for: forCount, against, mixed }: TallyCount) => {
    const box = node('div', '', 'tally-split');
    const track = node('div', '', 'tally-split-track');
    const labels = node('div', '', 'tally-split-labels');
    track.setAttribute('aria-hidden', 'true');

    for (const [people, stance] of [[forCount, 'praise'], [mixed, 'mixed'], [against, 'complain']] as const) {
      if (!people) continue;
      const part = node('span', '', `tally-${stance}`);
      part.style.flexGrow = String(people);
      track.append(part);
      labels.append(node('span', `${numberLabel(people)} ${SIDES[stance].toLowerCase()}`, `tally-stance tally-${stance}`));
    }

    box.append(track, labels);

    return box;
  };

  type Row = ReturnType<typeof rankTally>['ranked'][number];

  function redraw() {
    const active = document.activeElement?.closest<HTMLDetailsElement>('details[data-tally-key]')?.dataset.tallyKey;
    const rows = rankTally([...options.values()], view, level);
    products.hidden = !hasProducts;
    heading.hidden = hasProducts;

    const evidence = ({ tally, titles }: Row): HTMLElement[] => {
      const parts: HTMLElement[] = [splitBar(tally.count)];
      const reason = reasons.get(tally.key);

      if (reason) parts.unshift(node('p', reason, 'tally-reason'));

      if (titles.length) {
        const nested = node('ol', '', 'tally-list');
        nested.append(...titles.map((title) => buildRow({ tally: title, titles: [] }, tally.name)));
        parts.push(nested);
      }

      return [...parts, ...receipts(tally)];
    };

    const nameOf = ({ tally, maker }: Row) => {
      const label = node('span', '', 'tally-name');
      label.append(node('span', tally.name, 'tally-title'));

      if (maker && !tally.name.toLowerCase().includes(maker.toLowerCase())) label.append(node('small', maker));

      return label;
    };

    const buildRow = (row: Row, within = row.maker): HTMLElement => {
      const { tally, titles, maker } = row;
      const key = within ? `${within}/${tally.key}` : tally.key;
      const state = JSON.stringify([view, maker, reasons.get(tally.key), tally.count, titles.length]);
      const before = drawn.get(key);

      if (before?.state === state) return before.item;
      const item = node('li');
      const disclosure = node('details', '', 'tally-row');
      disclosure.dataset.tallyKey = key;
      disclosure.open = open.has(key);
      const summary = node('summary');
      summary.append(nameOf(row), strip(marksOf(tally.reads), scale), figures(tally.count, [view]));
      const details = node('div', '', 'tally-row-details');

      const drawEvidence = () => {
        if (!details.children.length) details.append(...evidence(row));
      };

      if (open.has(key)) drawEvidence();
      disclosure.addEventListener('toggle', () => {
        if (!disclosure.isConnected) return;

        if (disclosure.open) {
          open.add(key);
          drawEvidence();
        } else open.delete(key);
      });
      disclosure.append(summary, details);
      item.append(disclosure);
      drawn.set(key, { state, item });

      return item;
    };

    // The stage shows the thread's comments colouring in as they're read, then the
    // two firsts: most people for it, and most upvotes.
    const leads = settled ? tallyLeads(rows.ranked.map(({ tally }) => tally)) : {};

    const winners = rows.ranked.filter(({ tally }) => tally === leads.people || tally === leads.upvotes)
      .sort((a) => (a.tally === leads.people ? -1 : 1));

    const drawStage = () => {
      const state = JSON.stringify(settled ? [level, ...winners.map(({ tally }) => tally.key)] : 'reading');
      stage.hidden = settled && !winners.length;

      if (state !== staged) {
        staged = state;
        stage.classList.toggle('tally-solo', settled && winners.length === 1);

        if (!settled) {
          const marks = counting.toSorted((a, b) => b.score - a.score).slice(0, READING_SHOWN).map(({ id, score }) => ({ id, score }));
          stage.replaceChildren(...(marks.length ? clouds([marks], 1.9) : []));
        } else {
          const drawings = winners.length ? clouds(winners.map(({ tally }) => marksOf(tally.reads)), winners.length > 1 ? 1.5 : 1) : [];
          stage.replaceChildren(...winners.map((row, index) => {
            const { tally } = row;
            const firsts = (['people', 'upvotes'] as const).filter((by) => leads[by] === tally);
            const tile = node('button', '', 'tally-tile');
            tile.type = 'button';
            tile.dataset.lead = tally.key;
            tile.setAttribute('aria-controls', leadDetails.id);
            const text = node('span', '', 'tally-tile-text');
            text.append(node('span', `Most ${firsts.join(' and ')}`, 'tally-badge'), nameOf(row), figures(tally.count, firsts));
            text.append(node('span', '', 'tally-reason'));
            tile.append(drawings[index]!, text);
            tile.addEventListener('click', () => {
              openLead = openLead === tally.key ? undefined : tally.key;
              redraw();
            });

            return tile;
          }));
        }

        leadDetails.replaceChildren();
      }

      if (!settled) {
        for (const option of options.values()) {
          for (const [id, stance] of Object.entries(option.reads)) {
            if (stance !== 'off') stage.querySelector(`[data-comment="${CSS.escape(id)}"]`)?.setAttribute('class', `tally-${stance}`);
          }
        }
      }

      const shown = winners.find(({ tally }) => tally.key === openLead);
      const shownState = JSON.stringify([shown?.tally.key, shown && reasons.get(shown.tally.key), view]);

      for (const tile of stage.querySelectorAll<HTMLElement>('.tally-tile')) {
        tile.setAttribute('aria-expanded', String(tile.dataset.lead === shown?.tally.key));
        tile.querySelector('.tally-reason')!.textContent = reasons.get(tile.dataset.lead!) ?? '';
      }

      if (leadDetails.hidden === !shown && leadDetails.dataset.shown === shownState && leadDetails.children.length) return;
      leadDetails.dataset.shown = shownState;
      leadDetails.hidden = !shown;
      leadDetails.replaceChildren(...(shown ? evidence(shown) : []));
    };

    drawStage();

    const waiting = [...pending].map(([key, name]) => {
      const before = drawn.get(`pending/${key}`);

      if (before) return before.item;
      const item = node('li', '', 'tally-pending');
      item.append(node('span', name, 'tally-name'), node('span', 'reading…'));
      drawn.set(`pending/${key}`, { state: '', item });

      return item;
    });

    syncNodes(list, [...rows.ranked.filter((row) => !winners.includes(row)).map((row) => buildRow(row)), ...waiting]);
    syncNodes(onceList, rows.once.map((row) => buildRow(row)));
    once.hidden = !rows.once.length;
    countOnce.textContent = `Named by one person · ${numberLabel(rows.once.length)}`;

    if (active && !document.activeElement?.closest('details[data-tally-key]')) {
      const current = [...root.querySelectorAll<HTMLDetailsElement>('details[data-tally-key]')].find((item) => item.dataset.tallyKey === active);
      current?.querySelector('summary')?.focus({ preventScroll: true });
    }
  }

  const scheduleDraw = () => {
    if (drawFrame != null) return;
    drawFrame = requestAnimationFrame(() => {
      drawFrame = undefined;

      if (!signal.aborted) redraw();
    });
  };

  const finish = (message: string, failed = false) => {
    running = false;
    settled = true;
    submit.disabled = false;
    reset.disabled = false;
    reset.hidden = !activeQuestion;
    pending.clear();
    redraw();
    status.textContent = message;
    retry.hidden = !failed;
  };

  const showProgress = () => {
    status.textContent = pending.size ? `Counted ${options.size} of ${counted(options.size + pending.size, 'option')}…` : 'Summing up why…';
  };

  const onEvent = (event: TallyEvent) => {
    switch (event.type) {
      case 'question':
        if (!activeQuestion) defaultQuestion = event.question;
        showQuestion(event.question);

        if (document.activeElement !== input) input.value = event.question;
        break;
      case 'listed':
        pending.set(event.option.key, event.option.name);
        hasProducts ||= event.option.titles.length > 0;
        showProgress();
        scheduleDraw();
        break;
      case 'option':
        pending.delete(event.option.key);
        options.set(event.option.key, event.option);
        hasProducts ||= event.option.titles.length > 0;
        showProgress();
        scheduleDraw();
        break;
      case 'why':
        // Written once every Option is counted, unless it was kept from an earlier visit.
        settled ||= options.size > 0 && !pending.size;
        reasons.set(event.key, event.text);
        scheduleDraw();
        break;
      case 'done':
        finish(options.size ? `${counted([...options.values()].filter((option) => speakersOf(option.count)).length, 'option')} · ${counted(eligible, 'comment')}` : 'No options to rank in the comments Reddit loaded.');
        break;
      case 'error':
        finish(event.error, true);
        break;
    }
  };

  const run = async (value: string) => {
    if (running) return;
    running = true;
    settled = false;
    retry.hidden = true;
    submit.disabled = true;
    reset.disabled = true;
    activeQuestion = value;
    showQuestion(value || defaultQuestion);
    showEditor(false);

    for (const button of suggestions.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.textContent === value));

    pending.clear();
    options.clear();
    reasons.clear();
    open.clear();
    drawn.clear();
    openLead = undefined;
    redraw();
    status.textContent = `Reading ${counted(eligible, 'comment')}…`;

    if (value) {
      questions.save({ question: value });
      updateRecent();
    }

    try {
      for await (const event of streamNdjson<TallyEvent>('/api/tally', { thread, question: value }, signal)) onEvent(event);

      if (running) throw new Error('The tally was interrupted.');
    } catch (error) {
      if (!signal.aborted) finish(error instanceof Error ? error.message : String(error), true);
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = input.value.trim();
    void run(value === defaultQuestion ? '' : value);
  });
  reset.addEventListener('click', () => { input.value = defaultQuestion; void run(''); });
  retry.addEventListener('click', () => { void run(activeQuestion); });
  suggest.addEventListener('click', async () => {
    suggest.disabled = true;
    suggestions.textContent = 'Finding questions these comments can answer…';

    try {
      for await (const event of streamNdjson<TallyEvent>('/api/tally-questions', { thread }, signal)) {
        if (event.type !== 'questions') continue;
        suggestions.replaceChildren(...event.questions.map((text) => {
          const button = resultButton(text);
          button.addEventListener('click', () => { input.value = text; void run(text); });

          return button;
        }));

        if (!event.questions.length) suggestions.textContent = 'No other questions found.';
      }
    } catch (error) {
      if (!signal.aborted) suggestions.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      suggest.disabled = false;
    }
  });

  submit.disabled = true;
  reset.disabled = true;
  redraw();

  return onEvent;
}
