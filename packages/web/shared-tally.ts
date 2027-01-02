import { countsInTally, plainComment, QUOTE_CHARS, rankTally, speakersOf, STANCE_MARKS, streamNdjson, tallyLead, tallySides, type OptionTally, type TallyEvent, type TallyLevel, type TallyView, type Thread, type ThreadAskEvent, type ThreadTurn, type TitleTally } from '@truescore/gmaps-shared';
import { z } from 'zod';
import { counted, numberLabel, resultButton, resultNode as node } from './shared-dom';
import { renderMarkdown } from './markdown';

const historySchema = z.array(z.object({ question: z.string(), answer: z.string().optional() })).catch([]);

const signedLabel = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${numberLabel(Math.abs(value))}`;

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

function segments<T extends string>(label: string, choices: [T, string][], select: (value: T) => void) {
  const group = node('fieldset', '', 'tally-segments');
  const options = node('div', '', 'tally-segment-options');
  group.append(node('legend', label, 'visually-hidden'), options);

  for (const [value, text] of choices) {
    const row = node('label');
    const radio = node('input');
    radio.type = 'radio';
    radio.name = label;
    radio.value = value;
    radio.checked = value === choices[0]?.[0];
    radio.addEventListener('change', () => select(value));
    row.append(radio, node('span', text));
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
  const section = node('section', '', 'tally-answers');
  const form = node('form', '', 'shared-form tally-ask');
  const input = node('input');
  input.placeholder = 'Ask the thread…';
  input.setAttribute('aria-label', 'Ask a question about this thread');
  input.enterKeyHint = 'send';
  input.maxLength = 3000;
  input.required = true;
  const send = resultButton('Ask', 'submit');
  const log = node('div', '', 'tally-chat');
  const status = node('p', '', 'shared-meta');
  status.setAttribute('role', 'status');
  const history = threadHistory(`truescore:thread:${thread.id}:answers`);
  form.append(input, send);
  section.append(log, status);
  root.append(section, form);

  const turn = (question: string, answer = '') => {
    const article = node('article');
    const box = node('div', '', 'tally-answer');
    article.append(node('h3', question), box);
    renderAnswer(box, answer, byId, url);
    log.append(article);

    return box;
  };

  history.turns.forEach(({ question, answer }) => turn(question, answer));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const question = input.value.trim();

    if (!question || send.disabled) return;
    send.disabled = true;
    input.value = '';
    status.textContent = 'Reading the thread…';
    const box = turn(question);
    box.parentElement?.scrollIntoView({ block: 'start' });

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
        status.textContent = error instanceof Error ? error.message : String(error);
        input.value = question;
      }
    } finally {
      send.disabled = false;
    }
  });
}

export function mountTally(root: HTMLElement, thread: Thread, url: string, signal: AbortSignal) {
  const eligible = thread.comments.filter(countsInTally).length;
  const byId = new Map(thread.comments.map((comment) => [comment.id, comment]));
  const options = new Map<string, OptionTally>();
  const reasons = new Map<string, string>();
  const pending = new Map<string, string>();
  const open = new Set<string>();
  let view: TallyView = 'people';
  let level: TallyLevel = 'makers';
  let defaultQuestion = thread.title;
  let activeQuestion = '';
  let running = true;
  let hasProducts = false;
  let drawFrame: number | undefined;
  const header = node('div', '', 'tally-header');
  const status = node('p', `Reading ${counted(eligible, 'comment')}…`, 'shared-meta tally-status');
  status.setAttribute('role', 'status');
  const retry = resultButton('Try again');
  retry.hidden = true;
  const question = node('span', '', 'tally-question');
  const controls = node('div', '', 'tally-controls');
  const list = node('ol', '', 'tally-list');
  const once = node('details', '', 'shared-disclosure tally-once');
  const countOnce = node('summary');
  const onceList = node('ol', '', 'tally-list');
  once.append(countOnce, onceList);
  once.hidden = true;

  const editor = node('details', '', 'shared-disclosure tally-editor');
  const edit = node('summary');
  edit.append(question, ' ', node('span', 'Change question', 'tally-change'));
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
  editor.append(edit, form, suggest, reset, suggestions);
  const people = segments<TallyView>('Rank by', [['people', 'People'], ['upvotes', 'Upvotes']], (value) => { view = value; redraw(); });
  const products = segments<TallyLevel>('Show', [['makers', 'Makers'], ['products', 'Products']], (value) => { level = value; redraw(); });
  products.hidden = true;
  controls.append(people, products);
  header.append(editor, status, retry, controls);
  root.append(header, list, once);

  if (thread.comments.length) mountAsk(root, thread, url, byId, signal);

  const figures = ({ count }: TitleTally) => {
    const [forCount, againstCount] = tallySides(count, view);
    const line = node('span', '', 'tally-figures');

    const figure = (value: string, label: string) => {
      const metric = node('span');
      metric.append(node('strong', value), `\u00a0${label}`);
      line.append(metric);
    };

    if (forCount) figure(numberLabel(forCount), 'for');

    if (againstCount) figure(numberLabel(againstCount), 'against');

    if (view === 'people' && count.mixed) figure(numberLabel(count.mixed), 'mixed');

    // The ranking not in force, so a row shows whether people and upvotes agree.
    if (view === 'people') figure(signedLabel(count.upFor - count.upAgainst), 'upvotes');
    else figure(signedLabel(count.for - count.against), 'people');

    return line;
  };

  const netFigure = ({ count }: TitleTally) => {
    const [forCount, againstCount] = tallySides(count, view);
    const net = forCount - againstCount;
    const figure = node('strong', signedLabel(net), `tally-net${net > 0 ? ' tally-praise' : net < 0 ? ' tally-complain' : ''}`);
    figure.append(node('span', ' net', 'visually-hidden'));

    return figure;
  };

  const receipts = (row: TitleTally) => {
    const comments = node('ul', '', 'tally-receipts');

    const entries = Object.entries(row.reads).flatMap(([id, stance]) => {
      const comment = byId.get(id);

      return comment ? [{ comment, stance }] : [];
    }).sort((a, b) => Number(a.stance === 'mixed') - Number(b.stance === 'mixed') || b.comment.score - a.comment.score);

    for (const { comment, stance } of entries) {
      const item = node('li');
      const side = { praise: 'For', complain: 'Against', mixed: 'Mixed', off: 'Off topic' }[stance];
      const link = commentLink(url, comment.id, '');
      link.append(node('span', `${STANCE_MARKS[stance].text} ${side}`, `tally-stance tally-${stance}`), `${counted(comment.score, 'point')} · u/${comment.author}`);
      const text = plainComment(comment.body);
      const quote = node('div', text, 'tally-quote');
      item.append(link, quote);

      if (text.length > QUOTE_CHARS) {
        quote.textContent = `${text.slice(0, QUOTE_CHARS)}…`;
        const more = node('button', 'Show all', 'tally-more');
        more.type = 'button';
        more.addEventListener('click', () => {
          renderMarkdown(quote, comment.body);
          more.remove();
        });
        item.append(more);
      }

      comments.append(item);
    }

    return comments;
  };

  function redraw() {
    const active = document.activeElement?.closest<HTMLDetailsElement>('details[data-tally-key]')?.dataset.tallyKey;
    const rows = rankTally([...options.values()], view, level);
    products.hidden = !hasProducts;

    const lead = tallyLead(rows.ranked.map(({ tally }) => tally));

    const buildRow = ({ tally, titles, maker }: typeof rows.ranked[number], within = maker): HTMLLIElement => {
      const item = node('li');
      const disclosure = node('details', '', 'tally-row');
      const key = within ? `${within}/${tally.key}` : tally.key;
      disclosure.dataset.tallyKey = key;
      disclosure.open = open.has(key);
      const summary = node('summary');
      const label = node('span', tally.name, 'tally-name');

      if (maker && !tally.name.toLowerCase().includes(maker.toLowerCase())) label.append(node('small', maker));

      if (tally === lead) {
        item.className = 'tally-lead';
        summary.append(node('span', 'First by people and upvotes', 'tally-badge'));
      }

      summary.append(label, netFigure(tally), figures(tally));
      const evidence = node('div', '', 'tally-row-details');

      const drawEvidence = () => {
        if (evidence.children.length) return;

        if (titles.length) {
          const products = node('ol', '', 'tally-list');
          products.append(...titles.map((title) => buildRow({ tally: title, titles: [] }, tally.name)));
          evidence.append(products);
        }

        evidence.append(receipts(tally));
      };

      if (open.has(key)) drawEvidence();
      disclosure.addEventListener('toggle', () => {
        if (!disclosure.isConnected) return;

        if (disclosure.open) {
          open.add(key);
          drawEvidence();
        } else open.delete(key);
      });
      const reason = reasons.get(tally.key);

      if (reason) summary.append(node('span', reason, 'tally-reason'));
      disclosure.append(summary, evidence);
      item.append(disclosure);

      return item;
    };

    const waiting = [...pending.values()].map((name) => {
      const item = node('li', '', 'tally-pending');
      item.append(node('span', name, 'tally-name'), node('span', 'reading…'));

      return item;
    });

    list.replaceChildren(...rows.ranked.map((row) => buildRow(row)), ...waiting);
    onceList.replaceChildren(...rows.once.map((row) => buildRow(row)));
    once.hidden = !rows.once.length;
    countOnce.textContent = `Named by one person · ${numberLabel(rows.once.length)}`;

    if (active) {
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
    submit.disabled = false;
    reset.disabled = false;
    reset.hidden = !activeQuestion;
    pending.clear();
    redraw();
    status.textContent = message;
    retry.hidden = !failed;
  };

  const showProgress = () => {
    const listed = options.size + pending.size;
    status.textContent = pending.size ? `Reading ${counted(eligible, 'comment')} · ${options.size} of ${counted(listed, 'option')} counted…` : 'Summing up why each is rated as it is…';
  };

  const onEvent = (event: TallyEvent) => {
    switch (event.type) {
      case 'question':
        question.textContent = event.question === thread.title ? '' : event.question;

        if (!activeQuestion) defaultQuestion = event.question;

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
    retry.hidden = true;
    submit.disabled = true;
    reset.disabled = true;
    activeQuestion = value;
    question.textContent = value || (defaultQuestion === thread.title ? '' : defaultQuestion);
    editor.open = false;

    for (const button of suggestions.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.textContent === value));

    pending.clear();
    options.clear();
    reasons.clear();
    open.clear();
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

  return onEvent;
}
