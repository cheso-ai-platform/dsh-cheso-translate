import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const bundle = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');

function client(saved = new Map(), browser = {}) {
  const slots = new Map();
  let definition;
  const render = (type, props) => ({ type, props });
  const ctx = {
    locale: { bind: () => key => key, getLocale: () => ({ active: 'en' }) },
    effect() {},
    uiConversation: { events: { register: value => { definition = value; } } },
    slots: {
      inject: (_slot, register) => register(),
      register: ({ name, key }, component) => slots.set(key ?? name, component),
    },
  };
  runInNewContext(bundle, {
    URL, URLSearchParams, AbortController,
    document: { hidden: false },
    localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    ...browser.globals,
    window: { __ModuleLoader__: {
      load: ({ factory }) => factory(name => name === 'react/jsx-runtime' ? { jsx: render, jsxs: render } : browser.react ?? {}).apply(ctx),
    } },
  });
  return {
    definition, tail: slots.get('conversation.chat.turnTail'), tool: slots.get('cheso_translate_file'),
    preview: slots.get('dsh-cheso-translate-preview'),
  };
}

const site = 'https://cheso.ai';
const queued = { site, job_id: 'tlj_first', status: 'QUEUED', name: 'source.pdf', target_language: 'zh' };

function content(card) {
  return [{ type: 'text', text: 'Task submitted.\n[cheso-translate-card]' + JSON.stringify(card) }];
}

function result(turn, callId, card, surfaceOp = 'append') {
  return { type: 'tool/result', surfaceOp, data: { turn, message: { source: { callId }, content: content(card) } } };
}

function call(turn, callId, name = 'cheso_translate_file') {
  return { type: 'tool/call', data: { turn, callId, name } };
}

function replay(definition, turn, events) {
  const opening = { type: 'turn/start', data: { turn } };
  const start = definition.match(opening);
  const initial = definition.start({}, { event: opening });
  const state = events.reduce((current, event) => {
    const match = definition.match(event);
    return match?.id === start.id ? definition.update({ state: current }, { event }) : current;
  }, initial);
  const published = definition.buildLocationData({ id: start.id, state }, 'turn', null);
  return { data: new Map(published ? [[published.key, published.value]] : []) };
}

test('a replayed queued job renders below the reply even with the tool group collapsed', () => {
  const { definition, tail, tool } = client();
  const t = key => key;
  const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', queued)]);
  const cards = tail({ turn, t });
  assert.equal(cards.length, 1);
  assert.deepEqual({ ...cards[0].props.initial }, queued);
  assert.equal(tool({ phase: 'result', block: { content: content(queued) }, t }), null);
});

test('a request waiting in DSH gets a card and polls by queue ID until it has a job ID', async () => {
  const pending = { site, queue_id: 'local-queue-id', status: 'waiting_submission', name: 'source.pdf' };
  const submitted = { ...pending, status: 'QUEUED', job_id: 'tlj_submitted' };
  let poll;
  let cardUpdate;
  const requests = [];
  const { definition, tail, tool } = client(new Map(), {
    react: {
      useState(initial) {
        const value = typeof initial === 'function' ? initial() : initial;
        return [value, update => { if (typeof update === 'function') cardUpdate = update(value); }];
      },
      useEffect: effect => effect(),
    },
    globals: {
      setTimeout: callback => { poll = callback; return 1; },
      clearTimeout() {},
      async fetch(_url, options) {
        requests.push(JSON.parse(options.body));
        return Response.json(submitted);
      },
    },
  });
  const t = key => key;
  const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', pending)]);
  const [card] = tail({ turn, t });
  assert.equal(tool({ phase: 'result', block: { content: content(pending) }, t }), null);
  const [header] = card.type(card.props).props.children;
  assert.equal(header.props.children[1].props.children, 'waitingSubmission');
  await poll();
  assert.deepEqual(requests, [{ site, action: 'queue-status', queue_id: pending.queue_id }]);
  assert.equal(cardUpdate.job_id, submitted.job_id);
});

test('the card sends cancellation with the queue ID or the Cheso job ID', async () => {
  const pending = { site, queue_id: 'local-queue-id', status: 'waiting_submission', name: 'source.pdf' };
  const requests = [];
  let cardUpdate;
  const { definition, tail } = client(new Map(), {
    react: {
      useState(initial) {
        const value = typeof initial === 'function' ? initial() : initial;
        return [value, update => { if (typeof update === 'function') cardUpdate = update(value); }];
      },
      useEffect() {},
    },
    globals: {
      async fetch(_url, options) {
        const request = JSON.parse(options.body);
        requests.push(request);
        const reference = request.job_id ? { job_id: request.job_id } : { queue_id: request.queue_id };
        return Response.json({ canceled: true, card: { ...reference, site, status: 'CANCELED' } });
      },
    },
  });
  const cancelButton = initial => {
    const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', initial)]);
    const [card] = tail({ turn, t: key => key });
    const groups = card.type(card.props).props.children;
    return groups.flatMap(group => group?.props?.children ?? [])
      .find(child => child?.type === 'button' && child.props.children === 'cancelSubmission');
  };
  assert.ok(cancelButton({ ...pending, status: 'submitting' }));
  assert.equal(cancelButton({ ...pending, status: 'submitting', cancel_requested: true }), undefined);
  assert.equal(cancelButton({ ...pending, status: 'SUCCEEDED', job_id: 'tlj_done' }), undefined);
  await cancelButton(pending).props.onClick();
  await cancelButton({ site, status: 'RUNNING', job_id: 'tlj_started' }).props.onClick();
  assert.deepEqual(requests, [
    { site, action: 'queue-cancel', queue_id: pending.queue_id },
    { site, action: 'queue-cancel', job_id: 'tlj_started' },
  ]);
  assert.equal(cardUpdate.status, 'CANCELED');
});

test('uses one card per task in the same turn and keeps source details when status is refreshed', () => {
  const { definition, tail } = client();
  const finished = { site, job_id: queued.job_id, status: 'SUCCEEDED', files: [
    { file_id: 'file_result', version: 1, name: 'source_zh.pdf', format: 'pdf' },
  ] };
  const turn = replay(definition, 6, [
    call(6, 'create'),
    result(6, 'create', queued),
    call(6, 'status', 'cheso_translate_status'),
    result(6, 'status', finished),
    result(6, 'unknown', { ...queued, job_id: 'tlj_unknown' }),
    result(6, 'status', { ...queued, job_id: 'tlj_private' }, 'hidden'),
  ]);
  const cards = tail({ turn, t: key => key });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].props.initial.status, 'SUCCEEDED');
  assert.equal(cards[0].props.initial.name, 'source.pdf');
  assert.equal(cards[0].props.initial.files[0].name, 'source_zh.pdf');
});

test('does not render the translation report as a result file', () => {
  const { definition, tail } = client(new Map(), {
    react: {
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect() {},
    },
  });
  const finished = {
    ...queued,
    status: 'SUCCEEDED',
    files: [
      { file_id: 'file_result', version: 1, name: 'source_zh.md', format: 'md' },
      { file_id: 'file_report', version: 1, name: 'translation-report.json', format: 'json' },
    ],
  };
  const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', finished)]);
  const [card] = tail({ turn, t: key => key });
  const cardBody = card.type(card.props).props.children;
  const children = cardBody.reduce((all, child) => all.concat(Array.isArray(child) ? child : [child]), []);
  const resultFiles = children.filter(child => child?.props?.result?.file).map(child => child.props.result.file.name);
  assert.equal(resultFiles.length, 1);
  assert.equal(resultFiles[0], 'source_zh.md');
});

test('a restored preview opens the exact translation in Cheso and can toggle on the original', () => {
  const address = 'dsh-resource://cheso-translation/example';
  const result = {
    site, job_id: queued.job_id,
    file: { file_id: 'file_translated', version: 3, name: 'source_zh.pdf', format: 'pdf' },
  };
  let comparing = true;
  const { preview } = client(new Map([[address, JSON.stringify(result)]]), {
    react: {
      useState: () => [comparing, update => { comparing = update(comparing); }],
      useRef: () => ({ current: null }),
    },
  });
  const panel = preview({
    useTabInfo: () => ({ tab: { navigation: { address } } }),
    t: key => key === 'open' ? '在 Cheso 中打开' : key,
  });
  const [header, previewBody] = panel.type(panel.props).props.children;
  const [name, controls] = header.props.children;
  const [toggle, button] = controls.props.children;
  assert.equal(name.props.children, 'source_zh.pdf');
  const link = button.type(button.props);
  const url = new URL(link.props.href);
  assert.equal(url.origin, site);
  assert.equal(url.pathname, '/assets/file_translated');
  assert.equal(url.searchParams.get('version'), '3');
  assert.equal(url.searchParams.get('utm_source'), 'dsh');
  assert.equal(link.props.target, '_blank');
  assert.equal(link.props.children, '在 Cheso 中打开');
  assert.equal(previewBody.props['data-compare'], true);
  assert.equal(toggle.props.children, 'translatedOnly');
  toggle.props.onClick();
  const [compareHeader, compareBody] = panel.type(panel.props).props.children;
  assert.equal(compareHeader.props.children[1].props.children[0].props.children, 'compare');
  assert.equal(compareBody.props['data-compare'], false);
  const onlyTranslation = compareBody.props.children[1];
  assert.equal(onlyTranslation.props['aria-label'], 'translated');
});

test('a confirmed result survives reopening without showing a stale queued status or polling again', async () => {
  const saved = new Map();
  const file = { file_id: 'file_result', version: 4, name: 'source_zh.pdf', format: 'pdf' };
  let poll;
  let requests = 0;
  let timers = 0;
  const browser = {
    react: {
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: effect => effect(),
    },
    globals: {
      setTimeout: callback => { poll = callback; return ++timers; },
      clearTimeout() {},
      async fetch(_url, options) {
        requests++;
        assert.equal(JSON.parse(options.body).action, 'status');
        return Response.json({
          status: 'SUCCEEDED', site, job_id: queued.job_id, files: [file], target_language: 'zh',
        });
      },
    },
  };

  const render = initial => {
    const { definition, tail } = client(saved, browser);
    const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', initial)]);
    const [card] = tail({ turn, t: key => key });
    const [header] = card.type(card.props).props.children;
    const [label, status] = header.props.children;
    return [label.props.name, status.props.children];
  };

  assert.deepEqual(render(queued), ['source.pdf', 'queued']);
  await poll();
  assert.deepEqual(render(queued), ['source_zh.pdf', 'done']);
  assert.equal(requests, 1);
  assert.equal(timers, 1);
  assert.deepEqual(render({ ...queued, site: 'https://other.example' }), ['source.pdf', 'queued']);
  assert.deepEqual(render({ ...queued, status: 'FAILED' }), ['source.pdf', 'failed']);
});

test('a mounted card shows a newer tool result and stops polling', () => {
  const saved = new Map();
  const state = new Map();
  const effects = new Map();
  const pendingEffects = [];
  let hook = 0;
  let timers = 0;
  const clearedTimers = [];
  const { tail } = client(saved, {
    react: {
      useState(initial) {
        const index = hook++;
        if (!state.has(index)) state.set(index, typeof initial === 'function' ? initial() : initial);
        return [state.get(index), update => {
          state.set(index, typeof update === 'function' ? update(state.get(index)) : update);
        }];
      },
      useEffect(effect, deps) {
        const index = hook++;
        const previous = effects.get(index);
        if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
        pendingEffects.push(() => {
          previous?.cleanup?.();
          effects.set(index, { deps, cleanup: effect() });
        });
      },
    },
    globals: {
      setTimeout: () => ++timers,
      clearTimeout: timer => clearedTimers.push(timer),
    },
  });
  function render(initial) {
    hook = 0;
    const cards = new Map([[queued.job_id, initial]]);
    const [card] = tail({ turn: { data: new Map([['cheso-translate-turn-cards', cards]]) }, t: key => key });
    const [header] = card.type(card.props).props.children;
    const [label, status] = header.props.children;
    for (const effect of pendingEffects.splice(0)) effect();
    return [label.props.name, status.props.children];
  }

  assert.deepEqual(render(queued), ['source.pdf', 'queued']);
  const running = { ...queued, status: 'RUNNING' };
  render(running);
  assert.deepEqual(render(running), ['source.pdf', 'running']);
  render(queued);
  assert.deepEqual(render(queued), ['source.pdf', 'running']);

  const finished = { ...queued, status: 'SUCCEEDED', files: [
    { file_id: 'file_translated', version: 1, name: 'source_zh.pdf', format: 'pdf' },
  ] };
  render(finished);
  assert.deepEqual(render(finished), ['source_zh.pdf', 'done']);
  assert.deepEqual(clearedTimers, [1]);
  saved.clear();
  render(queued);
  assert.deepEqual(render(queued), ['source_zh.pdf', 'done']);
  assert.equal(timers, 1);
});
