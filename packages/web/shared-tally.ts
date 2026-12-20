import { countsInTally, rankTally, signedNet, streamNdjson, tallySides, type OptionTally, type TallyEvent, type TallyLevel, type TallyView, type Thread, type ThreadAskEvent, type ThreadTurn, type TitleTally } from '@truescore/gmaps-shared';
import { z } from 'zod';
import { counted, numberLabel, resultButton, resultNode as node } from './shared-dom';
import { renderMarkdown } from './markdown';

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

function segments<T extends string>(label: string, choices: [T, string][], select: (value: T) => void) {
  const group = node('fieldset', '', 'tally-segments');
  group.append(node('legend', label));

  for (const [value, text] of choices) {
    const row = node('label');
    const radio = node('input');
    radio.type = 'radio';
    radio.name = label;
    radio.value = value;
    radio.checked = value === choices[0]?.[0];
    radio.addEventListener('change', () => select(value));
    row.append(radio, node('span', text));
    group.append(row);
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
  const section = node('section', '', 'shared-section');
  section.id = 'thread-ask';
  const form = node('form', '', 'shared-form');
  const input = node('input');
  input.id = 'thread-ask-input';
  input.placeholder = 'What would you like to know?';
  input.maxLength = 3000;
  input.required = true;
  const label = node('label', 'Ask the thread');
  label.htmlFor = input.id;
  const send = resultButton('Ask', 'submit');
  const log = node('div', '', 'tally-chat');
  const status = node('p', '', 'shared-meta');
  status.setAttribute('role', 'status');
  const history = threadHistory(`truescore:thread:${thread.id}:answers`);
  form.append(input, send);
  section.append(label, log, form, status);
  root.append(section);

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

  return input;
}

export function mountTally(root: HTMLElement, thread: Thread, url: string, signal: AbortSignal) {
  const eligible = thread.comments.filter(countsInTally).length;
  const byId = new Map(thread.comments.map((comment) => [comment.id, comment]));
  const options = new Map<string, OptionTally>();
  const reasons = new Map<string, string>();
  const open = new Set<string>();
  let view: TallyView = 'people';
  let level: TallyLevel = 'makers';
  let defaultQuestion = thread.title;
  let activeQuestion = '';
  let running = true;
  let announced = 0;
  let hasProducts = false;
  let drawFrame: number | undefined;
  const header = node('div', '', 'tally-header');
  const status = node('p', 'Reading Reddit comments…', 'shared-meta tally-status');
  status.setAttribute('role', 'status');
  const retry = resultButton('Try again');
  retry.hidden = true;
  const question = node('h2');
  const controls = node('div', '', 'tally-controls');
  const list = node('ol', '', 'tally-list');
  const once = node('details', '', 'shared-disclosure tally-once');
  const countOnce = node('summary');
  const onceList = node('ol', '', 'tally-list');
  once.append(countOnce, onceList);
  once.hidden = true;

  const editor = node('details', '', 'shared-disclosure tally-editor');
  const edit = node('summary', 'Change tally question');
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
  const reset = resultButton('Use post question');
  form.append(input, recent, submit);
  editor.append(edit, form, suggest, reset, suggestions);
  const people = segments<TallyView>('Rank by', [['people', 'People'], ['upvotes', 'Upvotes']], (value) => { view = value; redraw(); });
  const products = segments<TallyLevel>('Show', [['makers', 'Makers'], ['products', 'Products']], (value) => { level = value; redraw(); });
  products.hidden = true;
  controls.append(people, products);
  header.append(question, node('p', `${counted(eligible, 'eligible comment')} · Reddit Tally`, 'shared-meta'), editor, controls);
  root.append(header, status, retry, list, once);

  if (thread.comments.length) {
    const jump = node('a', 'Ask the thread', 'shared-action-link');
    jump.href = '#thread-ask';
    controls.prepend(jump);
    const askInput = mountAsk(root, thread, url, byId, signal);
    jump.addEventListener('click', (event) => {
      event.preventDefault();
      askInput.focus();
    });
  }

  const figures = (row: TitleTally) => {
    const [forCount, againstCount] = tallySides(row.count, view);
    const line = node('span', '', 'tally-figures');
    line.append(
      node('span', `${numberLabel(forCount)} for`, 'tally-for'),
      node('span', `${numberLabel(againstCount)} against`, 'tally-against'),
      node('span', `${signedNet(forCount - againstCount)} net`, 'tally-net'),
    );

    if (view === 'people' && row.count.mixed) line.append(node('span', `${numberLabel(row.count.mixed)} mixed`));

    return line;
  };

  const receipts = (row: TitleTally) => {
    const comments = node('ul', '', 'tally-receipts');
    const votes = node('p', `${row.count.for} people for · ${row.count.against} against · ${row.count.mixed} mixed. ${row.count.upFor} upvotes for · ${row.count.upAgainst} against.`, 'shared-meta');

    const entries = Object.entries(row.reads).flatMap(([id, stance]) => {
      const comment = byId.get(id);

      return comment ? [{ comment, stance }] : [];
    }).sort((a, b) => b.comment.score - a.comment.score);

    for (const { comment, stance } of entries) {
      const item = node('li');
      const side = { praise: 'For', complain: 'Against', mixed: 'Mixed', off: 'Off topic' }[stance];
      item.append(
        node('span', side, `tally-stance tally-${stance}`),
        commentLink(url, comment.id, `u/${comment.author} · ${counted(comment.score, 'point')}`),
        node('p', comment.body),
      );
      comments.append(item);
    }

    const wrap = node('div', '', 'tally-evidence');
    wrap.append(votes, comments);

    return wrap;
  };

  function redraw() {
    const active = document.activeElement?.closest<HTMLDetailsElement>('details[data-tally-key]')?.dataset.tallyKey;
    const rows = rankTally([...options.values()], view, level);
    products.hidden = !hasProducts;

    const buildRow = ({ tally, titles, maker }: typeof rows.ranked[number]) => {
      const item = node('li');
      const disclosure = node('details', '', 'tally-row');
      const key = maker ? `${maker}/${tally.key}` : tally.key;
      disclosure.dataset.tallyKey = key;
      disclosure.open = open.has(key);
      const summary = node('summary');
      const label = node('span', tally.name, 'tally-name');

      if (maker && !tally.name.toLowerCase().includes(maker.toLowerCase())) label.append(node('small', maker));
      summary.append(label, figures(tally));
      const evidence = node('div', '', 'tally-row-details');

      const drawEvidence = () => {
        if (evidence.children.length) return;
        evidence.append(receipts(tally));

        for (const title of titles) {
          const child = node('details', '', 'shared-disclosure tally-product');
          const summary = node('summary');
          summary.append(node('span', title.name), figures(title));
          child.append(summary, receipts(title));
          evidence.append(child);
        }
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

    list.replaceChildren(...rows.ranked.map(buildRow));
    onceList.replaceChildren(...rows.once.map(buildRow));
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
    status.textContent = message;
    retry.hidden = !failed;
  };

  const onEvent = (event: TallyEvent) => {
    switch (event.type) {
      case 'question':
        question.textContent = event.question === thread.title ? '' : event.question;

        if (!activeQuestion) defaultQuestion = event.question;

        if (document.activeElement !== input) input.value = event.question;
        break;
      case 'listed':
        announced++;
        hasProducts ||= event.option.titles.length > 0;
        products.hidden = !hasProducts;
        status.textContent = `Reading ${counted(announced, 'option')}…`;
        break;
      case 'option':
        options.set(event.option.key, event.option);
        hasProducts ||= event.option.titles.length > 0;
        scheduleDraw();
        break;
      case 'why':
        reasons.set(event.key, event.text);
        scheduleDraw();
        break;
      case 'done':
        finish(options.size ? '' : 'No options to rank in the comments Reddit loaded.');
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
    announced = 0;
    options.clear();
    reasons.clear();
    open.clear();
    redraw();
    status.textContent = 'Reading Reddit comments…';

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
