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
    sessions: { binding: browser.binding ?? (() => undefined) },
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
      load: ({ factory }) => factory(name => name === 'react/jsx-runtime' ? { jsx: render, jsxs: render } : {
        useSyncExternalStore: (_, getSnapshot) => getSnapshot(), ...browser.react,
      }).apply(ctx),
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

test('a waiting card polls by queue ID until Cheso accepts the file', async () => {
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

test('an unresolved card asks for verification and an accepted job polls only by Cheso ID', async t => {
  for (const accepted of [false, true]) {
    await t.test(accepted ? 'accepted job' : 'waiting request', async () => {
      const initial = {
        site, queue_id: 'local-queue-id', name: 'source.pdf',
        ...(accepted ? { job_id: 'tlj_submitted', status: 'QUEUED' } : { status: 'waiting_submission' }),
      };
      let displayed = initial;
      let poll;
      const requests = [];
      const { definition, tail } = client(new Map(), {
        react: {
          useState(initial) {
            return typeof initial === 'function' ? [displayed, update => { displayed = update(displayed); }] : [initial, () => {}];
          },
          useEffect: effect => effect(),
        },
        globals: {
          setTimeout: callback => { poll = callback; return 1; },
          clearTimeout() {},
          async fetch(_url, options) {
            const request = JSON.parse(options.body);
            requests.push(request);
            return request.action === 'queue-status' ? Response.json({ error: 'queue_missing' }, { status: 404 })
              : Response.json({ site, job_id: initial.job_id, status: 'RUNNING' });
          },
        },
      });
      const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', initial)]);
      const [card] = tail({ turn, t: key => key });
      card.type(card.props);
      await poll();
      const [header, ...details] = card.type(card.props).props.children;
      assert.deepEqual(requests, [accepted ? { site, action: 'status', job_id: initial.job_id }
        : { site, action: 'queue-status', queue_id: initial.queue_id }]);
      assert.equal(header.props.children[1].props.children, accepted ? 'running' : 'queueMissing');
      assert.equal(details.some(detail => detail?.props?.children === 'resubmitHint'), !accepted);
    });
  }
});

test('waiting and canceled cards have the same file header before and after submission', () => {
  const { definition, tail } = client(new Map(), {
    react: {
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect() {},
    },
  });
  for (const submitted of [false, true]) {
    for (const canceled of [false, true]) {
      const initial = {
        site, name: 'project.jpg', target_language: 'ja',
        ...(submitted ? { job_id: 'tlj_project' } : { queue_id: 'local-project' }),
        status: canceled ? 'CANCELED' : submitted ? 'QUEUED' : 'waiting_submission',
      };
      const turn = replay(definition, 1, [call(1, 'file'), result(1, 'file', initial)]);
      const [card] = tail({ turn, t: key => key });
      const view = card.type(card.props);
      assert.equal(view.props.className, 'dsh-cheso-translate-card');
      const [header, , actions] = view.props.children;
      const [label, status] = header.props.children;
      const [icon, copy] = label.type(label.props).props.children;
      assert.equal(icon.props.format, 'jpg');
      const svg = icon.type(icon.props);
      assert.equal(svg.type, 'svg');
      assert.equal(svg.props['aria-hidden'], 'true');
      assert.ok(svg.props.children.length > 0);
      assert.deepEqual(svg, icon.type({ format: 'PNG' }));
      assert.notDeepEqual(svg, icon.type({ format: 'pdf' }));
      assert.equal(copy.props.children[0].props.children, 'project.jpg');
      assert.equal(copy.props.children[1].props.children, 'Japanese');
      assert.equal(status.props.children, canceled ? 'canceled' : submitted ? 'queued' : 'waitingSubmission');
      assert.equal(status.props.state, canceled ? 'idle' : 'active');
      if (canceled) assert.ok(!actions);
      else assert.equal(actions.props.children[0].props.children, 'cancelSubmission');
    }
  }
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
  const result = {
    site, job_id: queued.job_id,
    file: { file_id: 'file_translated', version: 3, name: 'source_zh.pdf', format: 'pdf' },
  };
  let comparing = true;
  const address = 'dsh-resource://cheso-translation/' + encodeURIComponent(JSON.stringify([
    site, result.job_id, result.file.file_id, result.file.version, result.file.name, result.file.format,
  ]));
  const { preview } = client(new Map(), {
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

test('reopening the original waiting result recovers from the session without browser storage', async () => {
  const pending = { site, queue_id: 'local-queue-id', status: 'waiting_submission', name: 'source.pdf' };
  const file = { file_id: 'file_result', version: 4, name: 'source_zh.pdf', format: 'pdf' };
  const sessionId = 'session-translation';
  const saved = new Map();
  for (const update of [
    { ...pending, job_id: 'tlj_submitted', status: 'RUNNING' },
    { ...pending, job_id: 'tlj_submitted', status: 'SUCCEEDED', files: [file] },
    { ...pending, status: 'CANCELED' },
  ]) {
    let displayed = pending;
    let poll;
    const { definition, tail } = client(saved, {
      react: {
        useState(initial) {
          return typeof initial === 'function' ? [displayed, change => { displayed = change(displayed); }] : [initial, () => {}];
        },
        useEffect: effect => effect(),
      },
      globals: {
        setTimeout: callback => { poll = callback; return 1; },
        clearTimeout() {},
        async fetch(_url, options) {
          assert.deepEqual(JSON.parse(options.body), { site, action: 'queue-status', queue_id: pending.queue_id, session_id: sessionId });
          return Response.json(update);
        },
      },
    });
    const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', pending)]);
    const [card] = tail({ turn, sessionId, t: key => key });
    card.type(card.props);
    await poll();
    const view = card.type(card.props);
    assert.equal(displayed.status, update.status);
    assert.equal(view.props.className, 'dsh-cheso-translate-card');
    if (update.files) {
      const preview = view.props.children.flat().find(detail => detail?.props?.result)?.props.result;
      assert.equal(preview.file.name, file.name);
      assert.equal(preview.job_id, update.job_id);
    }
  }
  assert.equal(saved.size, 0);
  assert.doesNotMatch(bundle, /localStorage/);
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
    const cards = new Map([[queued.job_id, { callId: 'create', card: initial }]]);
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

test('session settlements render completed, failed and canceled cards on first paint without polling', () => {
  const sessionId = 'session-translation';
  const pending = { site, queue_id: 'waiting-1', status: 'waiting_submission', name: 'source.pdf' };
  const file = { file_id: 'translated', name: 'source; final_zh.pdf', version: 7, format: 'pdf' };
  const completed = 'Cheso tlj_first SUCCEEDED ' + JSON.stringify({ files: [file], source_language: 'en', target_language: 'zh' });
  const settled = (callId, kind, status, detail, extra = {}) => ({
    type: 'job/settled',
    data: { owner: sessionId, toolCall: { callId }, producerReported: true, cause: 'producer', kind, status, detail, ...extra },
  });
  const events = [
    call(6, 'one'), result(6, 'one', queued),
    call(6, 'two'), result(6, 'two', { ...queued, job_id: 'tlj_second' }),
    call(6, 'three'), result(6, 'three', pending),
    call(6, 'four'), result(6, 'four', { ...pending, queue_id: 'waiting-2' }),
    { type: 'turn/end', data: { turn: 6 } },
    settled('one', 'cheso-track', 'failed', 'Cheso tlj_first FAILED', { owner: 'unrelated' }),
    settled('one', 'cheso-track', 'failed', 'Cheso tlj_wrong FAILED'),
    settled('one', 'cheso-track', 'completed', completed),
    settled('two', 'cheso-track', 'failed', 'Cheso tlj_second FAILED {"failure_code":"encrypted"}'),
    settled('three', 'cheso-submit', 'completed', 'Cheso tlj_third SUBMITTED'),
    settled('three', 'cheso-track', 'completed', completed.replace('tlj_first', 'tlj_third')),
    settled('four', 'cheso-submit', 'killed', 'Cheso CANCELED'),
  ];
  const entries = events.map(event => ({ type: 'event', event }));
  const eventSource = { getSnapshot: () => ({ revision: 1, entries, change: { kind: 'replace', entries } }) };
  const { definition, tail } = client(new Map(), {
    binding: id => id === sessionId ? { eventSource } : undefined,
    react: {
      useState: value => [typeof value === 'function' ? value() : value, () => {}],
      useEffect: effect => effect(),
    },
    globals: {
      setTimeout() { assert.fail('terminal cards should not schedule a status check'); },
      fetch() { assert.fail('terminal cards need no network on mount'); },
    },
  });
  const turn = replay(definition, 6, events);
  const cards = tail({ turn, sessionId, t: key => key });
  const views = Array.from(cards, item => item.type(item.props));
  assert.deepEqual(views.map(view => view.props.children[0].props.children[1].props.children), ['done', 'failed', 'done', 'canceled']);
  assert.equal(views[1].props.children[1].props.children, 'password');
  for (const i of [0, 2]) {
    const result = views[i].props.children.flat().find(child => child?.props?.result).props.result;
    assert.equal(result.job_id, i === 0 ? 'tlj_first' : 'tlj_third');
    assert.deepEqual({ ...result.file }, file);
  }
});

test('credit failures show the task account and site-specific top-up link live and on replay', async () => {
  const sessionId = 'session-credits';
  const event = { type: 'job/settled', data: {
    owner: sessionId, toolCall: { callId: 'replayed' }, producerReported: true, cause: 'producer',
    kind: 'cheso-track', status: 'failed', detail: 'Cheso tlj_first FAILED {"failure_code":"INSUFFICIENT_CREDITS","account_label":"demo"}',
  } };
  const entries = [{ event }];
  const { definition, tail } = client(new Map(), {
    binding: () => ({ eventSource: { getSnapshot: () => ({ revision: 1, entries, change: { kind: 'replace', entries } }) } }),
    react: {
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: effect => effect(),
    },
    globals: { setTimeout() { assert.fail('failed cards should not poll'); } },
  });
  for (const [locale, expected] of [
    ['zh', '积分不足，请充值后重试'],
    ['en', 'Insufficient credits. Please top up and try again.'],
  ]) {
    const { messages } = JSON.parse(await readFile(new URL('../locale/' + locale + '.json', import.meta.url), 'utf8'));
    const render = (id, initial) => {
      const turn = replay(definition, 1, [call(1, id), result(1, id, initial)]);
      const [card] = tail({ turn, sessionId, t: key => messages[key] });
      const [header, detail] = card.type(card.props).props.children;
      assert.equal(header.props.children[1].props.children, messages.failed);
      return detail?.props?.children;
    };
    const failed = { ...queued, status: 'FAILED' };
    const credits = { ...failed, failure_code: ' insufficient_credits ', account_label: 'demo' };
    for (const [view, origin] of [
      [render('live', { ...credits, site: 'https://cheso.qq.com' }), 'https://cheso.qq.com'],
      [render('replayed', queued), site],
    ]) {
      const [account, hint] = view.props.children;
      assert.equal(account.props.children[0], messages.chesoAccount);
      assert.equal(account.props.children.at(-1).props.children, 'demo');
      const [message, link] = hint.props.children;
      assert.equal(message, expected);
      assert.equal(link.type, 'a');
      assert.equal(link.props.children, locale === 'zh' ? '去充值' : 'Top up');
      assert.equal(link.props.href, origin + '/agent/subscribe');
      assert.equal(link.props.target, '_blank');
      assert.equal(link.props.rel, 'noreferrer');
    }
    const [account, hint] = render('invalid', { ...credits, site: 'javascript:foo', account_label: undefined }).props.children;
    assert.ok(!account);
    assert.equal(hint.props.children[0], expected);
    assert.ok(!hint.props.children[1]);
    assert.equal(render('unknown', { ...failed, failure_code: 'OTHER_ERROR' }), 'OTHER_ERROR');
    assert.equal(render('missing', failed), undefined);
  }
});

test('a late settlement updates the original card, including older successes without file metadata', () => {
  const sessionId = 'session-older';
  const events = [call(1, 'create'), result(1, 'create', queued)];
  const entries = events.map(event => ({ event }));
  let snapshot = { revision: 1, entries, change: { kind: 'replace', entries } };
  const eventSource = { getSnapshot: () => snapshot };
  const { definition, tail } = client(new Map(), { binding: () => ({ eventSource }) });
  const turn = replay(definition, 1, events);
  const render = () => tail({ turn, sessionId, t: key => key })[0].props.initial;
  assert.equal(render().status, 'QUEUED');
  const append = data => {
    const entry = { event: { type: 'job/settled', data: {
      kind: 'cheso-track', owner: sessionId, toolCall: { callId: 'create' }, producerReported: true, ...data,
    } } };
    snapshot = { revision: snapshot.revision + 1, entries: [...snapshot.entries, entry], change: { kind: 'append', entries: [entry] } };
  };
  append({ status: 'killed', cause: 'teardown', detail: 'Cheso tlj_first CANCELED' });
  assert.equal(render().status, 'QUEUED');
  append({ status: 'completed', cause: 'producer', detail: 'Cheso tlj_first SUCCEEDED' });
  assert.equal(render().status, 'SUCCEEDED');
  assert.equal(render().files, undefined);
});

test('an aborted create recovers its reconciliation card by session and call ID only', async () => {
  const sessionId = 'session-one';
  const recovered = { site, queue_id: 'waiting-1', status: 'submission_unknown', name: 'source.pdf' };
  const requests = [];
  let card;
  let mounted = false;
  const { definition, tail } = client(new Map(), {
    react: {
      useState: initial => initial === undefined ? [card, value => { card = value; }] : [initial, () => {}],
      useEffect(effect) { if (!mounted) { mounted = true; effect(); } },
    },
    globals: {
      async fetch(_url, options) {
        requests.push(JSON.parse(options.body));
        return Response.json(recovered);
      },
    },
  });
  const failed = (callId, code) => ({
    type: 'tool/result', surfaceOp: 'append', data: {
      turn: 6, error: { name: 'AbortError', code },
      message: { source: { callId }, isError: true, content: [{ type: 'text', text: 'Error: tool call aborted' }] },
    },
  });
  const turn = replay(definition, 6, [
    call(6, 'create'), failed('create', 'ABORTED'),
    call(6, 'skipped'), failed('skipped', 'ABORTED_BEFORE_DISPATCH'),
    call(6, 'status', 'cheso_translate_status'), failed('status', 'ABORTED'),
    call(6, 'other', 'other_tool'), failed('other', 'ABORTED'),
  ]);
  const cards = tail({ turn, sessionId, t: key => key });
  assert.equal(cards.length, 1);
  const [entry] = cards;
  assert.equal(entry.type(entry.props), null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [{ action: 'recover-interrupted', session_id: sessionId, call_id: 'create' }]);
  assert.deepEqual(entry.type(entry.props).props.initial, recovered);
});

test('card polling respects rate limits and stops on repeated 404, forbidden or invalid credentials', async () => {
  for (const statuses of [[429, 404, 404, 404], [403], [401], [502, 502, 502, 502, 502, 502]]) {
    let check = 0;
    const timers = [];
    const { definition, tail } = client(new Map(), {
      react: {
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect: effect => effect(),
      },
      globals: {
        setTimeout(callback, delay) { timers.push({ callback, delay }); return timers.length; },
        clearTimeout() {},
        async fetch() {
          const status = statuses[check++];
          return Response.json({
            error: status === 401 ? 'fixed_token_rejected' : 'cheso_request_failed',
            retry_after: status === 429 ? 90 : undefined,
          }, { status });
        },
      },
    });
    const turn = replay(definition, 6, [call(6, 'create'), result(6, 'create', queued)]);
    const [card] = tail({ turn, t: key => key });
    card.type(card.props);
    for (const status of statuses) {
      await timers.shift().callback();
      if (status === 429) assert.equal(timers[0].delay, 90000);
    }
    assert.equal(timers.length, 0);
    assert.equal(check, statuses.length);
  }
});
