import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { test } from 'node:test';
import { apply } from '../lib/index.js';

const base = 'https://cheso.example';
const translations = '/api/v1/translations';

function plugin({ file, token, browserOrigin, approvals = [], records = new Map() } = {}) {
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
    })[key],
    inject(services, callback) {
      if (services.includes('connection')) {
        callback({ connection: { fetch: { register: route => routes.set(route.path, route) } } });
      }
    },
  };
  apply(ctx, { baseUrl: base, token });

  const callRoute = async (action, args = {}) => {
    const request = new Request('http://localhost/api/cheso-translate', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, site: base, ...args }),
    });
    return routes.get('/api/cheso-translate').fetch(request);
  };
  return { ctx, tools, callRoute, records, close: () => dispose?.() };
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

test('translates all four input categories using the confirmed source version', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, mime, type] of [
    ['paper.pdf', 'application/pdf', 'file'],
    ['screen.png', 'image/png', 'image'],
    ['page.html', 'text/html', 'file'],
    ['guide.md', 'text/markdown', 'file'],
  ]) {
    await t.test(name, async t => {
      const file = path.join(dir, name);
      const bytes = Buffer.from('fixture');
      await writeFile(file, bytes);
      const { tools } = plugin({ file, token: 'fixture-token' });
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        const route = new URL(url).pathname;
        calls.push(route);
        switch (route) {
          case '/api/v1/whoami':
            return identity();
          case '/api/v1/files/presign':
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
      const result = await tool.execute({ target_language: 'zh' }, {
        agent: { session: attachedSession(file, bytes, type) }, signal: new AbortController().signal,
      });
      assert.equal(result.job_id, 'tlj_demo');
      assert.equal(result.name, name);
      assert.match(tool.output.render({}, result)[0].text, /\[cheso-translate-card\]/);
      assert.deepEqual(calls, ['/api/v1/whoami', '/api/v1/files/presign', '/put', '/api/v1/files/confirm', translations + '/create']);
    });
  }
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

test('limits unfinished jobs to two and resumes the FIFO queue after restart and sign-in', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'translate-queue-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const bytes = Buffer.from('source text');
  await writeFile(file, bytes);
  const options = { file, records: new Map() };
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
        const job_id = path.basename(route);
        assert.ok(statuses.has(job_id), route);
        return body({ job_id, status: statuses.get(job_id) });
      }
    }
  });
  const submit = name => firstHost.tools.get('cheso_translate_file').execute({ target_language: 'zh' }, {
    agent: { session: attachedSession(name + '.md', bytes) }, signal: new AbortController().signal,
  });
  const first = submit('one');
  const second = submit('two');
  await until(() => submitted.length === 2);
  const third = await submit('three');
  const fourth = await submit('four');
  assert.equal(third.status, 'waiting_submission');
  assert.equal(fourth.status, 'waiting_submission');
  assert.equal(third.job_id, undefined);
  assert.equal((await (await firstHost.callRoute('queue-status', { queue_id: third.queue_id })).json()).name, 'three.md');
  assert.equal(submitted.length, 2);

  releaseCreates();
  await Promise.all([first, second]);
  firstHost.close();
  statuses.set('tlj_one', 'SUCCEEDED');
  const restarted = plugin(options);
  t.after(restarted.close);
  const get = async queue_id => (await restarted.callRoute('queue-status', { queue_id })).json();
  await until(async () => (await get(third.queue_id)).status === 'login_required');
  assert.equal(submitted.length, 2);
  authorize(options.records, 'new-token');
  assert.equal((await (await restarted.callRoute('login-check')).json()).status, 'signed_in');
  await until(async () => (await get(third.queue_id)).job_id === 'tlj_three');
  assert.equal((await get(fourth.queue_id)).status, 'waiting_submission');
  assert.deepEqual(submitted.slice(2), ['three']);

  statuses.set('tlj_two', 'FAILED');
  await restarted.callRoute('status', { job_id: 'tlj_two' });
  await until(async () => (await get(fourth.queue_id)).job_id === 'tlj_four');
  assert.deepEqual(submitted.slice(2), ['three', 'four']);

  statuses.set('tlj_three', 'CANCELED');
  await restarted.callRoute('status', { job_id: 'tlj_three' });
  assert.equal((await get(third.queue_id)).status, 'CANCELED');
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
  const openHost = token => {
    const host = plugin({ records, file, token });
    t.after(host.close);
    return host;
  };
  const submit = (host, name) => host.tools.get('cheso_translate_file').execute({ target_language: 'zh' }, {
    agent: { session: attachedSession(name + '.md', bytes) }, signal: new AbortController().signal,
  });
  const get = async (host, card) => (await host.callRoute('queue-status', { queue_id: card.queue_id })).json();
  const a = openHost('token-a');
  await submit(a, 'a-one');
  await submit(a, 'a-two');
  const waitingA = await submit(a, 'a-three');
  await until(async () => (await get(a, waitingA)).status === 'waiting_submission');
  a.close();

  const b = openHost('token-b');
  assert.equal((await submit(b, 'b-one')).job_id, 'tlj_b-one');
  assert.equal((await submit(b, 'b-two')).job_id, 'tlj_b-two');
  const waitingB = await submit(b, 'b-three');
  assert.equal((await get(b, waitingA)).status, 'account_paused');
  assert.equal((await get(b, waitingB)).status, 'waiting_submission');
  b.close();

  jobs.get('tlj_a-one').status = 'SUCCEEDED';
  const rotated = openHost('token-a-rotated');
  await until(async () => (await get(rotated, waitingA)).job_id === 'tlj_a-three');
  assert.equal((await get(rotated, waitingB)).status, 'account_paused');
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

test('preserves active legacy jobs and requires confirmation before submitting legacy waiting requests', async t => {
  const records = new Map();
  const accountKey = 'cheso-translate/queue-' + createHash('sha256').update(base).digest('hex');
  const queueId = '5bffa431-f7b0-4bcb-bdf6-5af68c5afc09';
  records.set(accountKey, { kind: 'grant', payload: [
    { id: 'legacy-running', retain: false, card: { site: base, status: 'RUNNING', job_id: 'tlj_existing' } },
    { id: queueId, retain: true, card: { site: base, status: 'waiting_submission', name: 'old.md' },
      input: { file_id: 'file_old', version: sourceVersion, name: 'old.md', target_language: 'zh' } },
  ] });
  const host = plugin({ records, token: 'fixture-token' });
  t.after(host.close);
  const submitted = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    switch (new URL(url).pathname) {
      case '/api/v1/whoami': return identity();
      case translations + '/tlj_existing': return body({ job_id: 'tlj_existing', status: 'RUNNING' });
      case translations + '/create':
        submitted.push(JSON.parse(request.body).file_id);
        return body({ job_id: 'tlj_old', status: 'QUEUED' });
      case translations + '/tlj_old': return body({ job_id: 'tlj_old', status: 'QUEUED' });
      default: assert.fail(String(url));
    }
  });
  const get = async () => (await host.callRoute('queue-status', { queue_id: queueId })).json();
  assert.equal((await get()).status, 'legacy_submission');
  assert.deepEqual(submitted, []);
  const resume = await host.callRoute('queue-resume', { queue_id: queueId });
  assert.equal((await resume.json()).status, 'waiting_submission');
  await until(async () => (await get()).job_id === 'tlj_old');
  assert.deepEqual(submitted, ['file_old']);
  const entries = records.get(accountKey).payload;
  assert.equal(entries.find(entry => entry.id === 'legacy-running').account, entries.find(entry => entry.id === queueId).account);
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
  const fromCard = await submit('cancel_card');
  const fromChat = await submit('cancel_chat');
  const claimed = await submit('claimed');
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
  assert.deepEqual(await cancelInChat(fromChat, conversation(fromChat)), { status: 'canceled', name: 'cancel_chat.md' });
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
  await until(async () => (await get(next)).job_id === 'tlj_next');
  assert.deepEqual(submitted, ['one', 'two', 'claimed', 'next']);
  assert.deepEqual(await cancelInChat(two, conversation(two)), { status: 'canceled', name: 'two.md' });
  statuses.set('tlj_next', 'SUCCEEDED');
  const finished = await callCancel(next);
  assert.equal(finished.canceled, false);
  assert.equal(finished.card.status, 'SUCCEEDED');
  assert.equal(finished.card.files[0].name, 'translated.md');
  assert.deepEqual(cancellations, ['tlj_one', 'tlj_claimed', 'tlj_two', 'tlj_next']);

  host.close();
  const restarted = plugin(options);
  t.after(restarted.close);
  for (const card of [fromCard, fromChat, claimed]) {
    const response = await restarted.callRoute('queue-status', { queue_id: card.queue_id });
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
