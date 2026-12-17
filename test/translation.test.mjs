import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { test } from 'node:test';
import { apply } from '../lib/index.js';

const base = 'https://cheso.example';
const translations = '/api/v1/translations';

function plugin({ file, token, browserOrigin, jobs, approvals = [], records = new Map(), sessions = new Map() } = {}) {
  const tools = new Map();
  const routes = new Map();
  let writes = Promise.resolve();
  let dispose;
  const attachments = { fileHostPath: () => file, imageHostPath: () => file };
  const ctx = {
    credentials: {
      readRecord: async key => records.get(key),
      modifyRecord(key, mutate) {
        const write = writes.then(async () => {
          const updated = await mutate(records.get(key));
          if (updated) records.set(key, updated);
          return records.get(key);
        });
        writes = write.catch(() => {});
        return write;
      },
    },
    effect(callback) { dispose = callback(); },
    tools: { register: definition => tools.set(definition.name, definition) },
    workingDirectory: { ensure: async () => path.dirname(file) },
    get: key => ({
      attachments,
      approval: { request: async request => { approvals.push(request.reason); return 'allowed-once'; } },
      webApp: { getAdvertisedUrl: () => browserOrigin },
      sessions, jobs,
    })[key],
    inject(services, callback) {
      if (services.includes('connection')) {
        callback({ connection: { fetch: { register: route => routes.set(route.path, route) } } });
      }
    },
  };
  const config = { baseUrl: base, token };
  apply(ctx, config);

  const callRoute = async (action, args = {}) => {
    const request = new Request('http://localhost/api/cheso-translate', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, site: base, ...args }),
    });
    return routes.get('/api/cheso-translate').fetch(request);
  };
  return { ctx, tools, callRoute, records, config, close: () => dispose?.() };
}

const body = data => Response.json({ code: 0, data });
const identity = (user_id = 'fixture-account') => body({ user: { user_id } });
const sourceVersion = 7;

function authorize(records, token) {
  const key = 'cheso/site-' + createHash('sha256').update(base).digest('hex');
  records.set(key, { kind: 'grant', payload: { authorization: {
    accessToken: token, refreshToken: 'fixture-refresh-token', expiresAt: Date.now() + 3600_000,
    clientId: 'fixture-client', tokenEndpoint: base + '/oauth/token',
  } } });
}

test('registers the Translate client for browser and device login despite cached legacy registration', async t => {
  for (const browserOrigin of ['http://localhost:7070/', undefined]) {
    await t.test(browserOrigin ? 'browser' : 'device', async t => {
      const { records, callRoute, close } = plugin({ browserOrigin });
      t.after(close);
      const key = 'cheso/site-' + createHash('sha256').update(base).digest('hex');
      const redirect = new URL('cheso-translate/oauth/callback', browserOrigin ?? 'http://127.0.0.1/').href;
      records.set(key, { kind: 'grant', payload: {
        clientId: 'legacy-client',
        clientRedirect: browserOrigin ? redirect : 'http://127.0.0.1/callback',
        clientLogoUri: 'https://www.deepseek.com/favicon.ico',
      } });

      let registrations = 0;
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        switch (new URL(url).pathname) {
          case '/.well-known/oauth-authorization-server':
            return Response.json({
              issuer: base,
              registration_endpoint: base + '/oauth/register',
              authorization_endpoint: base + '/oauth/authorize',
              device_authorization_endpoint: base + '/oauth/device_authorization',
              token_endpoint: base + '/oauth/token',
            });
          case '/oauth/register': {
            const registration = JSON.parse(options.body);
            assert.equal(registration.client_name, 'DeepSeek Harness Translate');
            assert.deepEqual(registration.redirect_uris, [redirect]);
            registrations++;
            return Response.json({ client_id: 'translate-client' });
          }
          case '/oauth/device_authorization':
            assert.equal(options.body.get('client_id'), 'translate-client');
            return Response.json({ device_code: 'device', user_code: 'user', verification_uri: base + '/oauth/device', expires_in: 300 });
          default:
            assert.fail(String(url));
        }
      });

      const challenge = await (await callRoute('login')).json();
      assert.equal(challenge.status, 'login_pending');
      if (browserOrigin) assert.equal(new URL(challenge.verification_uri).searchParams.get('client_id'), 'translate-client');
      else assert.equal(challenge.user_code, 'user');

      // After the challenge expires, the next login can reuse the new registration.
      const grant = records.get(key).payload;
      (browserOrigin ? grant.browser : grant.pending).expiresAt = 0;
      assert.equal((await (await callRoute('login')).json()).status, 'login_pending');
      assert.equal(registrations, 1);
    });
  }
});

function attachedSession(file, bytes, type = 'file') {
  const id = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  return {
    deriveMessages: () => [{
      role: 'user', source: { kind: 'user' },
      content: [{ type, attachment: { name: path.basename(file), attachmentId: id } }],
    }],
  };
}

function sessionHistory(file, bytes) {
  const events = [];
  const nodes = [];
  const session = {
    ...attachedSession(file, bytes),
    id: 'session-' + path.basename(file, '.md'),
    inheritedEventCount: 0,
    surface: { nodes },
    readEvents: async (start = 0) => events.slice(start),
    append(type, data, options) {
      const event = { seq: events.length, type, data, ...options };
      if (event.surfaceOp === 'append') nodes.push(event.seq);
      events.push(event);
      return event;
    },
  };
  return {
    session,
    async submit(tool, signal = new AbortController().signal, callId = 'original') {
      session.append('tool/call', { name: tool.name, callId });
      const card = await tool.execute({ target_language: 'zh' }, { callId, agent: { session }, signal });
      session.append('tool/result', { turn: 1, step: 1, message: {
        source: { callId }, content: tool.output.render({}, card),
      } }, { surfaceOp: 'append' });
      return card;
    },
    card() {
      const content = events[nodes[0]].data.message.content[0].text.split('\n').at(-1);
      return JSON.parse(content.slice('[cheso-translate-card]'.length));
    },
    events,
  };
}

test('translates attachments and a downloaded PDF using the confirmed source version', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, mime, type] of [
    ['paper.pdf', 'application/pdf', 'file'],
    ['screen.png', 'image/png', 'image'],
    ['page.html', 'text/html', 'file'],
    ['guide.md', 'text/markdown', 'file'],
    ['arxiv-2612.26943.pdf', 'application/pdf'],
  ]) {
    await t.test(name, async t => {
      const file = path.join(dir, name);
      const bytes = Buffer.from('fixture');
      await writeFile(file, bytes);
      const approvals = [];
      const { tools, close } = plugin({ file, token: 'fixture-token', approvals });
      t.after(close);
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        const route = new URL(url).pathname;
        calls.push(route);
        switch (route) {
          case '/api/v1/whoami':
            return identity();
          case '/api/v1/files/presign':
            assert.equal(approvals.length, type ? 0 : 1);
            if (!type) {
              assert.ok(approvals[0].includes(name));
              assert.ok(approvals[0].includes(base));
            }
            assert.equal(JSON.parse(options.body).mime_type, mime);
            return body({ file_id: 'file_source', version: sourceVersion, upload_url: 'https://store.example/put' });
          case '/put':
            assert.equal(options.method, 'PUT');
            assert.equal(options.headers['x-cheso-token'], undefined);
            assert.deepEqual(Buffer.from(await options.body.arrayBuffer()), bytes);
            return new Response(null);
          case '/api/v1/files/confirm':
            assert.deepEqual(JSON.parse(options.body), { file_id: 'file_source', version: sourceVersion });
            return body({});
          case translations + '/create':
            assert.deepEqual(JSON.parse(options.body), { file_id: 'file_source', version: sourceVersion, target_language: 'zh' });
            return body({ job_id: 'tlj_demo', status: 'QUEUED' });
          default:
            assert.fail(route);
        }
      });
      const tool = tools.get('cheso_translate_file');
      const result = await tool.execute({ target_language: 'zh', ...(type ? {} : { file }) }, {
        agent: { session: type ? attachedSession(file, bytes, type) : { deriveMessages: () => [] } },
        signal: new AbortController().signal,
      });
      assert.equal(result.job_id, 'tlj_demo');
      assert.equal(result.name, name);
      assert.match(tool.output.render({}, result)[0].text, /\[cheso-translate-card\]/);
      assert.deepEqual(calls, ['/api/v1/whoami', '/api/v1/files/presign', '/put', '/api/v1/files/confirm', translations + '/create']);
    });
  }
});

test('only insufficient credits includes a display label from the verified account', async t => {
  const host = plugin({ token: 'fixture' });
  t.after(host.close);
  let lookups = 0;
  let user;
  t.mock.method(globalThis, 'fetch', async url => {
    const route = new URL(url).pathname;
    if (route === '/api/v1/whoami') {
      lookups++;
      return body({ user });
    }
    const job_id = path.basename(route);
    const code = job_id === 'tlj_other' ? 'PASSWORD' : 'INSUFFICIENT_CREDITS';
    return body({ job_id, status: 'FAILED', failure: { code } });
  });
  const status = async job_id => (await host.callRoute('status', { job_id })).json();
  const cases = [
    ['demo', 'demo'], ['demo@example.com', 'de***@example.com'], ['13800001234', '***1234'],
    ['1040000123', '1040000123'], ['10400001234', '10400001234', '10400001234'],
    ['+86 138 0000 1234', '***1234'], ['+1 (202) 555-0123', '***0123'],
    [undefined, 'ID …1234'],
  ];
  for (const [username, expected, user_id = 'private-user-1234'] of cases) {
    user = { user_id, username };
    host.config.token = 'fixture-' + lookups;
    assert.equal((await status('tlj_credits')).account_label, expected);
    assert.equal((await status('tlj_other')).account_label, undefined);
  }
  assert.equal(lookups, cases.length);
});

test('checks the final result and signs only the paired source and exact result versions', async t => {
  const { tools, callRoute } = plugin({ token: 'fixture-token' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/api/v1/whoami') return identity();
    if (route === translations + '/tlj_demo') {
      return body({
        job_id: 'tlj_demo', status: 'SUCCEEDED', target_language: 'ja',
        source_file_id: 'file_source', source_version: 7,
        result_files: [
          { file_id: 'file_blocks', version: 1, path: 'meta.json', role: 'blocks' },
          { file_id: 'file_temp', version: 1, path: 'page.pdf', is_temp: true },
          { file_id: 'file_ja', version: 4, path: 'result/guide.ja.md', role: 'primary' },
        ],
      });
    }
    assert.equal(route, '/api/v1/files/download_url');
    const request = JSON.parse(options.body);
    if (request.file_id === 'file_source') {
      assert.equal(request.version, 7);
      return body(request.for_preview ? { version: 7, preview_session: 'source-grant' }
        : { attachment_url: 'https://store.example/original.md' });
    }
    assert.equal(request.version, 4);
    assert.equal(request.file_id, 'file_ja');
    return body(request.for_preview ? { version: 4, preview_session: 'fixture-grant' }
      : { attachment_url: 'https://store.example/translated.md' });
  });
  const view = await tools.get('cheso_translate_status').execute({ job_id: 'tlj_demo' }, { signal: new AbortController().signal });
  assert.deepEqual(view.files, [{ file_id: 'file_ja', version: 4, name: 'guide.ja.md', format: 'md' }]);
  const reference = { job_id: 'tlj_demo', file_id: 'file_ja', version: 4 };
  assert.equal((await callRoute('preview', { ...reference, version: 3 })).status, 404);
  assert.equal((await callRoute('preview-source', { ...reference, file_id: 'file_temp' })).status, 404);
  assert.equal((await callRoute('download', { ...reference, file_id: 'file_temp' })).status, 404);
  assert.equal((await callRoute('download', { ...reference, site: 'https://other.example' })).status, 400);
  assert.equal(calls.includes('/api/v1/files/download_url'), false);
  assert.deepEqual(await (await callRoute('preview', reference)).json(), {
    preview_session: 'fixture-grant', embed_url: base + '/embed/preview',
  });
  assert.deepEqual(await (await callRoute('preview-source', { ...reference, source_file_id: 'file_else', source_version: 9 })).json(), {
    preview_session: 'source-grant', embed_url: base + '/embed/preview',
  });
  assert.equal((await callRoute('download-source', { ...reference, version: 3 })).status, 404);
  assert.deepEqual(await (await callRoute('download-source', reference)).json(), {
    url: 'https://store.example/original.md',
  });
  assert.deepEqual(await (await callRoute('download', reference)).json(), {
    url: 'https://store.example/translated.md',
  });
});

test('requests sign-in before touching the original attachment', async t => {
  const { tools } = plugin({ file: '/unreadable/paper.pdf' });
  const fetchMock = t.mock.method(globalThis, 'fetch', () => assert.fail('Cheso should not be contacted before authorization'));
  const tool = tools.get('cheso_translate_file');
  const result = await tool.execute({ target_language: 'zh' }, {
    agent: { session: attachedSession('/unreadable/paper.pdf', Buffer.from('fixture')) },
    signal: new AbortController().signal, callId: 'call_01',
  });
  assert.deepEqual(result, { status: 'login_required', site: base, retry_call_id: 'call_01' });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('resumes the original request when authorization fails during upload or creation', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const rejectedPath of ['/api/v1/files/presign', translations + '/create']) {
    await t.test(rejectedPath, async t => {
      const file = path.join(dir, 'source.md');
      const bytes = Buffer.from('source text');
      await writeFile(file, bytes);
      const { tools, records } = plugin({ file });
      authorize(records, 'old-token');
      let uploads = 0;
      let jobs = 0;
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        const route = new URL(url).pathname;
        if (route === rejectedPath && options.headers['x-cheso-token'] === 'old-token') {
          return Response.json({}, { status: 401 });
        }
        switch (route) {
          case '/api/v1/whoami':
            return identity();
          case '/oauth/token':
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          case '/api/v1/files/presign':
            uploads++;
            assert.equal(JSON.parse(options.body).name, 'source.md');
            return body({ file_id: 'file_source', version: sourceVersion, instant: true });
          case translations + '/create':
            jobs++;
            assert.deepEqual(JSON.parse(options.body), {
              file_id: 'file_source', version: sourceVersion, target_language: 'ja', source_language: 'en',
            });
            return body({ job_id: 'tlj_resumed', status: 'QUEUED' });
          default:
            assert.fail(route);
        }
      });
      const tool = tools.get('cheso_translate_file');
      const session = attachedSession(file, bytes);
      const exec = { agent: { session }, signal: new AbortController().signal, callId: 'original' };
      const pending = await tool.execute({ target_language: 'ja', source_language: 'en' }, exec);
      assert.deepEqual(pending, { site: base, status: 'login_required', retry_call_id: 'original' });

      authorize(records, 'new-token');
      session.deriveMessages = () => [];
      if (rejectedPath === translations + '/create') await rm(file);
      const resumed = await tool.execute({ retry_call_id: pending.retry_call_id }, { ...exec, callId: 'resume' });
      assert.equal(resumed.job_id, 'tlj_resumed');
      assert.equal(resumed.name, 'source.md');
      assert.equal(uploads, 1);
      assert.equal(jobs, 1);
    });
  }
});

test('only one concurrent call can resume the same request', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const { tools, records } = plugin({ file });
  const tool = tools.get('cheso_translate_file');
  const exec = { agent: { session: attachedSession(file, bytes) }, signal: new AbortController().signal, callId: 'original' };
  const pending = await tool.execute({ target_language: 'zh' }, exec);
  authorize(records, 'new-token');
  let jobs = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    switch (new URL(url).pathname) {
      case '/api/v1/whoami':
        return identity();
      case '/api/v1/files/presign':
        return body({ file_id: 'file_source', version: sourceVersion, instant: true });
      case translations + '/create':
        jobs++;
        return body({ job_id: 'tlj_resumed', status: 'QUEUED' });
      default:
        assert.fail(String(url));
    }
  });

  const resume = callId => tool.execute({ retry_call_id: pending.retry_call_id }, { ...exec, callId });
  const first = resume('resume_a');
  await assert.rejects(resume('resume_b'), /正在恢复/);
  assert.equal((await first).job_id, 'tlj_resumed');
  assert.equal(jobs, 1);
  await assert.rejects(resume('resume_c'), /原请求已失效/);
});

async function until(predicate) {
  const end = Date.now() + 2000;
  while (!await predicate()) {
    if (Date.now() >= end) assert.fail('timed out waiting for the translation queue');
    await sleep(10);
  }
}

test('resumes the in-memory FIFO queue after sign-in and clears it after a host restart', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-queue-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const originalHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (originalHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = originalHome;
  });
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const thirdHistory = sessionHistory('three.md', bytes);
  const fourthHistory = sessionHistory('four.md', bytes);
  const options = { file, records: new Map(), sessions: new Map(
    [thirdHistory, fourthHistory].map(({ session }) => [session.id, session]),
  ) };
  authorize(options.records, 'old-token');
  const firstHost = plugin(options);
  t.after(firstHost.close);
  const submitted = [];
  const statuses = new Map();
  let releaseCreates;
  const createResponse = new Promise(resolve => { releaseCreates = resolve; });
  t.after(releaseCreates);

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url).pathname;
    switch (route) {
      case '/api/v1/whoami': return identity();
      case '/oauth/token': return Response.json({ error: 'invalid_grant' }, { status: 400 });
      case '/api/v1/files/presign': {
        const { name } = JSON.parse(options.body);
        return body({ file_id: path.basename(name, '.md'), version: sourceVersion, instant: true });
      }
      case translations + '/create': {
        const { file_id } = JSON.parse(options.body);
        if (file_id === 'three' && options.headers['x-cheso-token'] === 'old-token') {
          return Response.json({}, { status: 401 });
        }
        const job_id = 'tlj_' + file_id;
        submitted.push(file_id);
        assert.ok([...statuses.values()].filter(status => status === 'QUEUED' || status === 'RUNNING').length < 2);
        statuses.set(job_id, 'QUEUED');
        await createResponse;
        return body({ job_id, status: 'QUEUED' });
      }
      default: {
        if (route.endsWith('/cancel')) {
          const job_id = path.basename(path.dirname(route));
          assert.ok(statuses.has(job_id), route);
          statuses.set(job_id, 'CANCELED');
          return body({ job_id, status: 'CANCELED' });
        }
        const job_id = path.basename(route);
        assert.ok(statuses.has(job_id), route);
        const status = statuses.get(job_id);
        return body({ job_id, status, ...(status === 'SUCCEEDED' ? {
          result_files: [{ file_id: 'result-' + job_id, version: 1, path: 'translated.md' }],
        } : {}) });
      }
    }
  });
  const submit = (name, host = firstHost) => host.tools.get('cheso_translate_file').execute({ target_language: 'zh' }, {
    agent: { session: attachedSession(name + '.md', bytes) }, signal: new AbortController().signal,
  });
  const first = submit('one');
  const second = submit('two');
  await until(() => submitted.length === 2);
  const third = await thirdHistory.submit(firstHost.tools.get('cheso_translate_file'));
  const fourth = await fourthHistory.submit(firstHost.tools.get('cheso_translate_file'));
  assert.equal(third.status, 'waiting_submission');
  assert.equal(fourth.status, 'waiting_submission');
  assert.equal(third.job_id, undefined);
  assert.equal((await (await firstHost.callRoute('queue-status', { queue_id: third.queue_id })).json()).name, 'three.md');
  assert.equal(submitted.length, 2);

  releaseCreates();
  await Promise.all([first, second]);
  statuses.set('tlj_one', 'SUCCEEDED');
  await firstHost.callRoute('status', { job_id: 'tlj_one' });
  const get = async queue_id => (await firstHost.callRoute('queue-status', { queue_id })).json();
  await until(async () => (await get(third.queue_id)).status === 'login_required');
  assert.equal(submitted.length, 2);
  authorize(options.records, 'new-token');
  assert.equal((await (await firstHost.callRoute('login-check')).json()).status, 'signed_in');
  await until(async () => (await get(third.queue_id)).job_id === 'tlj_three');
  assert.equal(thirdHistory.card().status, 'waiting_submission');
  assert.equal((await get(fourth.queue_id)).status, 'waiting_submission');
  assert.deepEqual(submitted.slice(2), ['three']);

  statuses.set('tlj_two', 'FAILED');
  await firstHost.callRoute('status', { job_id: 'tlj_two' });
  await until(async () => (await get(fourth.queue_id)).job_id === 'tlj_four');
  assert.deepEqual(submitted.slice(2), ['three', 'four']);

  const fifth = await submit('five');
  assert.equal(fifth.status, 'waiting_submission');
  firstHost.close();
  const restarted = plugin(options);
  t.after(restarted.close);
  const expired = await restarted.callRoute('queue-status', { queue_id: fifth.queue_id });
  assert.equal(expired.status, 404);
  assert.deepEqual(await expired.json(), { error: 'queue_missing' });
  const accepted = await restarted.callRoute('status', { job_id: 'tlj_three' });
  assert.equal((await accepted.json()).status, 'QUEUED');
  const canceled = await restarted.callRoute('queue-cancel', { job_id: 'tlj_three', session_id: thirdHistory.session.id });
  assert.equal((await canceled.json()).card.status, 'CANCELED');
  assert.equal(thirdHistory.card().status, 'waiting_submission');
  assert.equal(thirdHistory.events.length, 2);
  statuses.set('tlj_four', 'SUCCEEDED');
  const finished = await restarted.callRoute('status', { job_id: 'tlj_four', session_id: fourthHistory.session.id });
  assert.equal((await finished.json()).files[0].name, 'translated.md');
  assert.equal(fourthHistory.events.length, 2);
  assert.deepEqual(submitted.slice(2), ['three', 'four']);
  assert.deepEqual([...options.records.keys()], ['cheso/site-' + createHash('sha256').update(base).digest('hex')]);
  assert.deepEqual(await readdir(dir), ['source.md']);
});

test('isolates queues by Cheso account and resumes them after a token change', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-account-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const records = new Map();
  const jobs = new Map();
  const submitted = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const path = new URL(url).pathname;
    const account = request.headers['x-cheso-token'] === 'token-b' ? 'b' : 'a';
    switch (path) {
      case '/api/v1/whoami': return identity(account);
      case '/api/v1/files/presign': return body({ file_id: JSON.parse(request.body).name, version: sourceVersion, instant: true });
      case translations + '/create': {
        const { file_id } = JSON.parse(request.body);
        assert.ok(file_id.startsWith(account + '-'), 'queued source crossed accounts');
        const job_id = 'tlj_' + file_id.slice(0, -3);
        jobs.set(job_id, { job_id, account, status: 'RUNNING' });
        submitted.push(job_id);
        return body(jobs.get(job_id));
      }
      default: {
        const job = jobs.get(path.split('/').at(-1));
        if (job?.account !== account) return Response.json({}, { status: 403 });
        return body(job);
      }
    }
  });
  const host = plugin({ records, file, token: 'token-a' });
  t.after(host.close);
  const submit = name => host.tools.get('cheso_translate_file').execute({ target_language: 'zh' }, {
    agent: { session: attachedSession(name + '.md', bytes) }, signal: new AbortController().signal,
  });
  const get = async card => (await host.callRoute('queue-status', { queue_id: card.queue_id })).json();
  await submit('a-one');
  await submit('a-two');
  const waitingA = await submit('a-three');
  await until(async () => (await get(waitingA)).status === 'waiting_submission');

  host.config.token = 'token-b';
  assert.equal((await submit('b-one')).job_id, 'tlj_b-one');
  assert.equal((await submit('b-two')).job_id, 'tlj_b-two');
  const waitingB = await submit('b-three');
  assert.equal((await get(waitingA)).status, 'account_paused');
  assert.equal((await get(waitingB)).status, 'waiting_submission');

  jobs.get('tlj_a-one').status = 'SUCCEEDED';
  host.config.token = 'token-a-rotated';
  await host.callRoute('login-check');
  await until(async () => (await get(waitingA)).job_id === 'tlj_a-three');
  assert.equal((await get(waitingB)).status, 'account_paused');
  assert.deepEqual(submitted, ['tlj_a-one', 'tlj_a-two', 'tlj_b-one', 'tlj_b-two', 'tlj_a-three']);
});

test('pauses an owned file when the account changes between upload and submission', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-account-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const { records, tools, callRoute, close } = plugin({ file });
  t.after(close);
  authorize(records, 'a');
  const submittedWith = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const account = options.headers['x-cheso-token'];
    switch (new URL(url).pathname) {
      case '/api/v1/whoami': return identity(account);
      case '/api/v1/files/presign':
        assert.equal(account, 'a');
        authorize(records, 'b');
        return body({ file_id: 'file_source', version: sourceVersion, instant: true });
      case translations + '/create':
        submittedWith.push(account);
        return body({ job_id: 'tlj_resumed', status: 'RUNNING' });
      case translations + '/tlj_resumed': return body({ job_id: 'tlj_resumed', status: 'RUNNING' });
      default: assert.fail(String(url));
    }
  });
  const card = await tools.get('cheso_translate_file').execute({ target_language: 'zh' }, {
    agent: { session: attachedSession(file, bytes) }, signal: new AbortController().signal,
  });
  const get = async () => (await callRoute('queue-status', { queue_id: card.queue_id })).json();
  assert.equal((await get()).status, 'account_paused');
  assert.deepEqual(submittedWith, []);

  authorize(records, 'a');
  assert.equal((await (await callRoute('login-check')).json()).status, 'signed_in');
  await until(async () => (await get()).job_id === 'tlj_resumed');
  assert.deepEqual(submittedWith, ['a']);
});

test('keeps unconfirmed slots and releases them after verifying the job or confirming its absence', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-queue-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const host = plugin({ file, token: 'fixture-token' });
  t.after(host.close);
  const creates = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    switch (new URL(url).pathname) {
      case '/api/v1/whoami': return identity();
      case '/api/v1/files/presign': return body({ file_id: JSON.parse(request.body).name, version: sourceVersion, instant: true });
      case translations + '/create': {
        const { file_id } = JSON.parse(request.body);
        creates.push(file_id);
        if (['one.md', 'two.md'].includes(file_id)) throw new TypeError('lost create response');
        return body({ job_id: 'tlj_' + file_id.split('.')[0], status: 'RUNNING' });
      }
      case translations + '/tlj_one': return body({
        job_id: 'tlj_one', status: 'CANCELED', source_file_id: 'one.md', source_version: sourceVersion, target_language: 'en',
      });
      case translations + '/tlj_other': return body({
        job_id: 'tlj_other', status: 'CANCELED', source_file_id: 'other.md', source_version: sourceVersion, target_language: 'en',
      });
      case translations + '/tlj_three': return body({ job_id: 'tlj_three', status: 'RUNNING' });
      case translations + '/tlj_four': return body({ job_id: 'tlj_four', status: 'RUNNING' });
      default: assert.fail(String(url));
    }
  });
  const submit = name => host.tools.get('cheso_translate_file').execute({ target_language: 'en' }, {
    agent: { session: attachedSession(name + '.md', bytes) }, signal: new AbortController().signal,
  });
  const one = await submit('one');
  const two = await submit('two');
  const three = await submit('three');
  const four = await submit('four');
  assert.equal(one.status, 'submission_unknown');
  assert.equal(two.status, 'submission_unknown');
  assert.equal(three.status, 'waiting_submission');
  assert.equal(four.status, 'waiting_submission');
  const get = async card => (await host.callRoute('queue-status', { queue_id: card.queue_id })).json();
  assert.notEqual((await host.callRoute('queue-reconcile', { queue_id: one.queue_id, job_id: 'tlj_other' })).status, 200);
  assert.equal((await get(one)).status, 'submission_unknown');
  assert.deepEqual(creates, ['one.md', 'two.md']);
  const linked = await host.callRoute('queue-reconcile', { queue_id: one.queue_id, job_id: 'tlj_one' });
  assert.equal((await linked.json()).status, 'CANCELED');
  await until(async () => (await get(three)).job_id === 'tlj_three');
  assert.deepEqual(creates, ['one.md', 'two.md', 'three.md']);
  const released = await host.callRoute('queue-reconcile', { queue_id: two.queue_id, no_job: true });
  assert.equal((await released.json()).status, 'CANCELED');
  await until(async () => (await get(four)).job_id === 'tlj_four');
  assert.deepEqual(creates, ['one.md', 'two.md', 'three.md', 'four.md']);
});

test('cancels waiting, submitting, and active translations from either entry point', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-cancel-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const options = { file, token: 'fixture-token', records: new Map() };
  const host = plugin(options);
  t.after(host.close);
  const submitted = [];
  const cancellations = [];
  const statuses = new Map();
  let releaseCreate;
  const createResponse = new Promise(resolve => { releaseCreate = resolve; });
  t.after(releaseCreate);
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const route = new URL(url).pathname;
    switch (route) {
      case '/api/v1/whoami': return identity();
      case '/api/v1/files/presign': {
        const { name } = JSON.parse(request.body);
        return body({ file_id: path.basename(name, '.md'), version: sourceVersion, instant: true });
      }
      case translations + '/create': {
        const { file_id } = JSON.parse(request.body);
        const job_id = 'tlj_' + file_id;
        submitted.push(file_id);
        if (file_id === 'claimed') await createResponse;
        statuses.set(job_id, 'QUEUED');
        return body({ job_id, status: 'QUEUED' });
      }
      default: {
        if (route.endsWith('/cancel')) {
          const job_id = path.basename(path.dirname(route));
          assert.ok(statuses.has(job_id), route);
          assert.equal(request.method, 'POST');
          assert.equal(request.body, undefined);
          cancellations.push(job_id);
          if (statuses.get(job_id) === 'SUCCEEDED') return Response.json({ code: 409 }, { status: 409 });
          if (job_id === 'tlj_claimed') return new Response(null, { status: 202 });
          statuses.set(job_id, 'CANCELED');
          return job_id === 'tlj_one' ? new Response(null, { status: 204 }) : body({ job_id, status: 'CANCELED' });
        }
        const job_id = path.basename(route);
        assert.ok(statuses.has(job_id), route);
        const status = statuses.get(job_id);
        return body({
          job_id, status,
          ...(status === 'SUCCEEDED' ? { result_files: [{ file_id: 'result', version: 1, path: 'translated.md' }] } : {}),
        });
      }
    }
  });
  const signal = new AbortController().signal;
  const create = host.tools.get('cheso_translate_file');
  const submit = name => create.execute({ target_language: 'zh' }, {
    agent: { session: attachedSession(name + '.md', bytes) }, signal,
  });
  const one = await submit('one');
  const two = await submit('two');
  const cardHistory = sessionHistory('cancel_card.md', bytes);
  const chatHistory = sessionHistory('cancel_chat.md', bytes);
  const claimedHistory = sessionHistory('claimed.md', bytes);
  const fromCard = await cardHistory.submit(create, signal);
  const fromChat = await chatHistory.submit(create, signal);
  const claimed = await claimedHistory.submit(create, signal);
  const next = await submit('next');
  const reference = card => card.queue_id ? { queue_id: card.queue_id } : { job_id: card.job_id };
  const callCancel = async card => (await host.callRoute('queue-cancel', reference(card))).json();
  assert.equal((await callCancel(fromCard)).card.status, 'CANCELED');
  assert.equal((await callCancel(fromCard)).canceled, true);

  const conversation = card => ({
    inheritedEventCount: 0,
    readEvents: async () => [
      { type: 'tool/call', data: { name: create.name, callId: 'original' } },
      { type: 'tool/result', data: { message: { source: { callId: 'original' }, content: create.output.render({}, card) } } },
    ],
  });
  const cancel = host.tools.get('cheso_translate_cancel');
  const cancelInChat = (card, session) => cancel.execute(reference(card), { agent: { session }, signal });
  await assert.rejects(cancelInChat(fromChat, conversation(fromCard)), /当前对话/);
  assert.deepEqual(await cancelInChat(fromChat, chatHistory.session), { status: 'canceled', name: 'cancel_chat.md' });
  assert.equal(cardHistory.events.length, 2);
  assert.equal(chatHistory.events.length, 2);
  assert.deepEqual(cancellations, []);

  assert.equal((await callCancel(one)).canceled, true);
  assert.deepEqual(cancellations, ['tlj_one']);
  await until(() => submitted.includes('claimed'));
  const pendingCancellation = await callCancel(claimed);
  assert.equal(pendingCancellation.canceled, false);
  assert.equal(pendingCancellation.card.cancel_requested, true);
  assert.deepEqual(await cancelInChat(claimed, conversation(claimed)), { status: 'cancel_requested', name: 'claimed.md' });
  assert.deepEqual(cancellations, ['tlj_one']);
  releaseCreate();
  const get = async card => (await host.callRoute('queue-status', { queue_id: card.queue_id })).json();
  await until(() => cancellations.includes('tlj_claimed'));
  assert.equal((await get(claimed)).cancel_requested, true);
  assert.equal((await get(next)).status, 'waiting_submission');
  statuses.set('tlj_claimed', 'CANCELED');
  assert.equal((await get(claimed)).status, 'CANCELED');
  assert.equal(claimedHistory.events.length, 2);
  await until(async () => (await get(next)).job_id === 'tlj_next');
  assert.deepEqual(submitted, ['one', 'two', 'claimed', 'next']);
  assert.deepEqual(await cancelInChat(two, conversation(two)), { status: 'canceled', name: 'two.md' });
  statuses.set('tlj_next', 'SUCCEEDED');
  const finished = await callCancel(next);
  assert.equal(finished.canceled, false);
  assert.equal(finished.card.status, 'SUCCEEDED');
  assert.equal(finished.card.files[0].name, 'translated.md');
  assert.deepEqual(cancellations, ['tlj_one', 'tlj_claimed', 'tlj_two', 'tlj_next']);

  for (const card of [fromCard, fromChat, claimed]) {
    const response = await host.callRoute('queue-status', { queue_id: card.queue_id });
    assert.equal((await response.json()).status, 'CANCELED');
  }
});

test('rejects a malformed cancellation response and coalesces concurrent retries', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-cancel-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const host = plugin({ file, token: 'fixture-token' });
  t.after(host.close);
  let releaseCancel;
  const cancelResponse = new Promise(resolve => { releaseCancel = resolve; });
  t.after(releaseCancel);
  let cancellationPosts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    switch (new URL(url).pathname) {
      case '/api/v1/whoami': return identity();
      case '/api/v1/files/presign': return body({ file_id: 'file_source', version: sourceVersion, instant: true });
      case translations + '/create':
      case translations + '/tlj_running': return body({ job_id: 'tlj_running', status: 'RUNNING' });
      case translations + '/tlj_running/cancel':
        if (++cancellationPosts === 1) return new Response('<html>Gateway error</html>', { headers: { 'content-type': 'text/html' } });
        await cancelResponse;
        return new Response(null, { status: 202 });
      default: assert.fail(String(url));
    }
  });
  const job = await host.tools.get('cheso_translate_file').execute({ target_language: 'en' }, {
    agent: { session: attachedSession(file, bytes) }, signal: new AbortController().signal,
  });
  const cancel = () => host.callRoute('queue-cancel', { job_id: job.job_id });
  assert.equal((await cancel()).status, 502);
  const status = await host.callRoute('status', { job_id: job.job_id });
  assert.equal((await status.json()).cancel_requested, undefined);

  const first = cancel();
  const create = host.tools.get('cheso_translate_file');
  const second = host.tools.get('cheso_translate_cancel').execute({ job_id: job.job_id }, {
    signal: new AbortController().signal,
    agent: { session: { readEvents: async () => [
      { type: 'tool/call', data: { name: create.name, callId: 'original' } },
      { type: 'tool/result', data: { message: { source: { callId: 'original' }, content: create.output.render({}, job) } } },
    ] } },
  });
  await until(() => cancellationPosts >= 2);
  releaseCancel();
  const [reply, modelResult] = await Promise.all([first, second]);
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).card.cancel_requested, true);
  assert.equal(modelResult.status, 'cancel_requested');
  assert.equal(cancellationPosts, 2);
});

function sessionJobs(sessions) {
  const active = new Map();
  const stops = new Map();
  let nextId = 0;
  return {
    stop(callId, cause = 'kill') { stops.get(callId)(cause); },
    start({ kind, owner, toolCall, label, run }) {
      const session = sessions.get(owner);
      const jobId = kind + '-' + ++nextId;
      const data = { kind, owner, toolCall, jobId, label, startedAt: Date.now() };
      const hooks = run();
      let cause = 'producer';
      stops.set(toolCall.callId, reason => { cause = reason; hooks.cancel(); });
      session.append('job/registered', data);
      active.set(jobId, hooks.done.then(({ status, detail }) => {
        session.append('job/settled', { ...data, status, detail, cause, producerReported: true, finishedAt: Date.now() });
        return { status };
      }));
      return jobId;
    },
    wait: id => active.get(id),
    remove: id => active.delete(id),
  };
}

test('credit failures preserve the masked account after restart without querying the new account', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-credits-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('translate this');
  await writeFile(file, bytes);
  const { session, events, submit } = sessionHistory('source.md', bytes);
  const sessions = new Map([[session.id, session]]);
  const host = plugin({ sessions, jobs: sessionJobs(sessions), file, token: 'original-token' });
  t.after(host.close);
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    switch (new URL(url).pathname) {
      case '/api/v1/whoami': return body({ user: { user_id: 'private-id', username: 'demo@example.com' } });
      case '/api/v1/files/presign': return body({ file_id: 'source', version: 1, instant: true });
      case translations + '/create': return body({ job_id: 'tlj_demo', status: 'QUEUED' });
      case translations + '/tlj_demo':
        return body({ job_id: 'tlj_demo', status: 'FAILED', failure: { code: 'INSUFFICIENT_CREDITS' } });
      default: assert.fail(String(url));
    }
  });
  const card = await submit(host.tools.get('cheso_translate_file'));
  assert.equal(card.account_label, undefined);
  session.append('turn/end', { turn: 1 });
  const query = async server => (await server.callRoute('status', { session_id: session.id, job_id: card.job_id })).json();
  assert.equal((await query(host)).account_label, 'de***@example.com');
  await until(() => events.some(event => event.type === 'job/settled'));
  assert.doesNotMatch(JSON.stringify(events), /private-id|original-token|demo@example/);
  host.close();
  const calls = fetch.mock.callCount();
  const restarted = plugin({ sessions, file, token: 'another-token' });
  t.after(restarted.close);
  const restored = await query(restarted);
  assert.equal(restored.failure_code, 'INSUFFICIENT_CREDITS');
  assert.equal(restored.account_label, 'de***@example.com');
  assert.equal(fetch.mock.callCount(), calls);
});

test('a closed turn restores submitted, completed and canceled translations from owned jobs after restart', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-jobs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from('translate this');
  const file = path.join(dir, 'source.md');
  await writeFile(file, bytes);
  const { session, events, submit } = sessionHistory('source.md', bytes);
  const sessions = new Map([[session.id, session]]);
  const flushed = [];
  sessions.flush = async current => { flushed.push(current.id); };
  const options = { sessions, jobs: sessionJobs(sessions), file, token: 'fixture-token' };
  const host = plugin(options);
  t.after(host.close);
  const statuses = new Map();
  let creates = 0;
  let lookups = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const route = new URL(url).pathname;
    if (route === '/api/v1/whoami') return identity();
    if (route.endsWith('/presign')) return body({ file_id: 'source', version: 1, instant: true });
    if (route === translations + '/create') {
      const job_id = 'tlj_job' + ++creates;
      statuses.set(job_id, 'QUEUED');
      return body({ job_id, status: 'QUEUED' });
    }
    const job_id = path.basename(route.endsWith('/cancel') ? path.dirname(route) : route);
    if (route.endsWith('/cancel')) statuses.set(job_id, 'CANCELED');
    lookups++;
    const status = statuses.get(job_id);
    return body({ job_id, status, result_files: [{ file_id: 'out', path: 'translated.md', version: 2 }] });
  });
  const create = host.tools.get('cheso_translate_file');
  const request = id => submit(create, undefined, id);
  const first = await request('first');
  const second = await request('second');
  const third = await request('third');
  const fourth = await request('fourth');
  const fifth = await request('fifth');
  const sixth = await request('sixth');
  assert.equal(creates, 2);
  session.append('turn/end', { turn: 1 });
  const session_id = session.id;
  const query = (server, card) => server.callRoute(card.job_id ? 'status' : 'queue-status', {
    session_id, ...(card.job_id ? { job_id: card.job_id } : { queue_id: card.queue_id }),
  }).then(response => response.json());
  await host.callRoute('queue-cancel', { session_id, queue_id: fourth.queue_id });
  await host.callRoute('queue-cancel', { session_id, job_id: second.job_id });
  await until(() => creates === 3);
  statuses.set('tlj_job3', 'SUCCEEDED');
  // No request from the queued card before acceptance. A backend status lookup observes completion.
  await query(host, { job_id: 'tlj_job3' });
  await until(() => creates === 4 && flushed.length >= 5);
  assert.equal(events.filter(e => e.type === 'tool/result').length, 6);
  assert.ok(events.slice(events.findIndex(e => e.type === 'turn/end') + 1).every(e => e.type.startsWith('job/')));
  assert.ok(events.some(e => e.type === 'job/settled' && e.data.detail.startsWith('Cheso tlj_job3 SUCCEEDED ')));
  assert.ok(events.some(e => e.type === 'job/settled' && e.data.detail === 'Cheso tlj_job4 SUBMITTED'));
  host.close();
  await sleep(10);
  const replayed = JSON.parse(JSON.stringify(events));
  sessions.set(session_id, { ...session, readEvents: async () => replayed });
  const restarted = plugin(options);
  t.after(restarted.close);
  assert.equal((await query(restarted, first)).status, 'QUEUED');
  statuses.delete(second.job_id);
  assert.equal((await query(restarted, second)).status, 'CANCELED');
  const beforeReopen = lookups;
  const done = await query(restarted, third);
  assert.equal(done.status, 'SUCCEEDED');
  assert.equal(done.files[0].name, 'translated.md');
  statuses.delete('tlj_job3');
  const offline = await query(restarted, third);
  assert.equal(offline.status, 'SUCCEEDED');
  assert.equal(offline.job_id, 'tlj_job3');
  assert.deepEqual(offline.files, done.files);
  assert.equal(lookups, beforeReopen);
  assert.equal((await query(restarted, fourth)).status, 'CANCELED');
  assert.equal((await query(restarted, fifth)).job_id, 'tlj_job4');
  assert.equal((await query(restarted, sixth)).error, 'queue_missing');
  const wrong = await restarted.callRoute('queue-status', { session_id: 'unrelated', queue_id: third.queue_id });
  assert.equal(wrong.status, 404);
  const cancel = await restarted.callRoute('queue-cancel', { session_id, queue_id: fifth.queue_id });
  assert.equal((await cancel.json()).card.status, 'CANCELED');
  assert.equal(creates, 4);
  assert.deepEqual(await readdir(dir), ['source.md']);
});

async function trackingFixture(t, respond) {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-tracking-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('test');
  await writeFile(file, bytes);
  const { session, submit, events } = sessionHistory(file, bytes);
  const sessions = new Map([[session.id, session]]);
  const jobs = sessionJobs(sessions);
  const host = plugin({ sessions, jobs, file, token: 'test' });
  t.after(host.close);
  const create = host.tools.get('cheso_translate_file');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url).pathname;
    if (route === '/api/v1/whoami') return identity();
    if (route.endsWith('/presign')) return body({ file_id: 'source', version: 1, instant: true });
    return respond(route.slice(translations.length), options);
  });
  const query = (action, fields) => host.callRoute(action, { session_id: session.id, ...fields });
  const settled = id => events.find(e => e.type === 'job/settled' && e.data.toolCall.callId === id)?.data;
  return { host, jobs, session, sessions, create, query, settled, submit: id => submit(create, undefined, id) };
}

test('interrupted POSTs remain recoverable after DSH discards both tool results', async t => {
  let controller;
  let posts = 0;
  const { session, create, query, submit } = await trackingFixture(t, (route, options) => {
    if (route === '/create' && ++posts <= 2) {
      controller.abort();
      options.signal.throwIfAborted();
    }
    return body({ job_id: 'tlj_next', status: 'RUNNING' });
  });
  for (const callId of ['one', 'two']) {
    controller = new AbortController();
    session.append('tool/call', { callId, name: create.name });
    await create.execute({ target_language: 'zh' }, { callId, signal: controller.signal, agent: { session } });
    session.append('tool/result', { error: { code: 'ABORTED' }, message: {
      source: { callId }, isError: true, content: [{ type: 'text', text: 'Error: tool call aborted' }],
    } }, { surfaceOp: 'append' });
  }
  const next = await submit('next');
  assert.equal(next.status, 'waiting_submission');
  assert.equal((await query('recover-interrupted', { session_id: 'other', call_id: 'one' })).status, 404);
  assert.equal((await query('recover-interrupted', { call_id: 'unknown' })).status, 404);
  const recover = async call_id => (await query('recover-interrupted', { call_id })).json();
  const first = await recover('one');
  assert.equal(first.status, 'submission_unknown');
  assert.notEqual(first.queue_id, (await recover('two')).queue_id);
  assert.equal(posts, 2);
  await query('queue-reconcile', { queue_id: first.queue_id, no_job: true });
  await until(() => posts === 3);
  assert.equal((await recover('one')).status, 'CANCELED');
  assert.equal((await recover('two')).status, 'submission_unknown');
  assert.equal((await (await query('queue-status', { queue_id: next.queue_id })).json()).job_id, 'tlj_next');
  assert.equal(posts, 3);
});

test('stopping a DSH submission waits for its dispatched POST and never cancels the remote translation', async t => {
  for (const cause of ['kill', 'teardown', 'timeout', 'rejected']) {
    await t.test(cause, async t => {
      let posts = 0;
      let release;
      const pending = new Promise(resolve => { release = resolve; });
      t.after(release);
      const { sessions, session, jobs, host, query, submit, settled } = await trackingFixture(t, async route => {
        if (route === '/create') {
          const job_id = 'tlj_' + ++posts;
          if (posts === 3) {
            await pending;
            if (cause === 'timeout') throw new TypeError('connection lost');
            if (cause === 'rejected') return Response.json({}, { status: 429 });
          }
          return body({ job_id, status: 'RUNNING' });
        }
        assert.equal(route, '/tlj_1');
        return body({ job_id: 'tlj_1', status: 'SUCCEEDED' });
      });
      await submit('first');
      await submit('second');
      const { queue_id } = await submit('third');
      await query('status', { job_id: 'tlj_1' });
      await until(() => posts === 3);
      jobs.stop('third', cause === 'teardown' ? cause : 'kill');
      await sleep(0);
      assert.equal(settled('third'), undefined);
      release();
      await until(() => settled('third'));
      assert.equal(posts, 3);
      if (cause === 'timeout' || cause === 'rejected') {
        const card = await (await query('queue-status', { queue_id })).json();
        assert.equal(card.status, cause === 'timeout' ? 'submission_unknown' : 'CANCELED');
        return;
      }
      assert.equal(settled('third').detail, 'Cheso tlj_3 SUBMITTED');
      host.close();
      const restarted = plugin({ sessions });
      t.after(restarted.close);
      const response = await restarted.callRoute('queue-status', { queue_id, session_id: session.id });
      assert.equal((await response.json()).job_id, 'tlj_3');
    });
  }
});

test('background checks back off, honor Retry-After and stop without fabricating a terminal state', async t => {
  let checks = 0;
  const { submit, settled, query } = await trackingFixture(t, route => {
    if (route === '/create') return body({ job_id: 'tlj_test', status: 'RUNNING' });
    checks++;
    if (checks === 1) return Response.json({}, { status: 429, headers: { 'Retry-After': '120' } });
    if (checks <= 4) return Response.json({}, { status: 404 });
    return body({ job_id: 'tlj_test', status: 'SUCCEEDED' });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await submit('test');
  await advance(8500);
  await advance(119999);
  assert.equal(checks, 1);
  await advance(1);
  assert.equal(checks, 2);
  await advance(14000);
  await advance(28000);
  assert.equal(checks, 4);
  assert.equal(settled('test').detail, 'Cheso tracking interrupted');
  await advance(600000);
  assert.equal(checks, 4);
  const refreshed = await (await query('status', { job_id: 'tlj_test' })).json();
  assert.equal(refreshed.status, 'SUCCEEDED');
});

test('canceling a missing historical job does not register a background watcher', async t => {
  const { session, create, query } = await trackingFixture(t, () => Response.json({}, { status: 404 }));
  const card = { job_id: 'tlj_expired', site: base, status: 'RUNNING' };
  session.append('tool/call', { name: create.name, callId: 'old' });
  session.append('tool/result', { message: {
    source: { callId: 'old' }, content: create.output.render({}, card),
  } }, { surfaceOp: 'append' });
  assert.equal((await query('queue-cancel', { job_id: card.job_id })).status, 404);
  assert.equal((await session.readEvents()).length, 2);
});

test('a blocked queue does not restart forbidden checks and resumes after a manual refresh', async t => {
  let posts = 0;
  let checks = 0;
  let restored = false;
  const { submit, settled, query } = await trackingFixture(t, route => {
    if (route === '/create') return body({ job_id: 'tlj_' + ++posts, status: 'RUNNING' });
    checks++;
    if (!restored) return Response.json({}, { status: 403 });
    return body({ job_id: route.slice(1), status: 'SUCCEEDED' });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await submit('first');
  await submit('second');
  const third = await submit('third');
  await advance(0);
  await advance(8500);
  assert.equal(settled('first').detail, 'Cheso tracking interrupted');
  assert.equal(settled('second').detail, 'Cheso tracking interrupted');
  await advance(7000);
  await advance(7000);
  assert.equal(checks, 2);
  assert.equal(posts, 2);
  restored = true;
  await query('status', { job_id: 'tlj_1' });
  await advance(0);
  assert.equal(posts, 3);
  assert.equal(settled('third').detail, 'Cheso tlj_3 SUBMITTED');
  assert.equal(third.status, 'waiting_submission');
});
