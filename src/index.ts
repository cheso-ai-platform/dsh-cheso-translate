import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { AccountChanged, ChesoApi, ChesoApiError, FixedTokenRejected } from './api';
import { CHESO_CALLBACK_PATH, ChesoAuthorization, LoginRequired } from './auth';
import { uploadTranslationSource, userAttachmentBlocks } from './files';
import { findTranslationResult, type TranslationSession } from './history';
import {
  LANGUAGES, SERVICE, TOOL_CANCEL, TOOL_CREATE, TOOL_LOGIN, TOOL_STATUS, httpUrl, insufficientCredits, isJobId, renderCard, terminal,
  type Card, type QueueCancellation,
} from './protocol';
import { TranslationJobs, type PollResult } from './jobs';
import { PollRetries } from './polling';
import { TranslationQueue } from './queue';

export const name = 'cheso-translate';
export const inject = ['tools', 'workingDirectory', 'credentials'];

export const Config = z.object({
  baseUrl: z.string().default('https://cheso.ai').description('Cheso site, e.g. https://cheso.qq.com for internal accounts.'),
  token: z.string().default('').description('Optional Cheso API token for this site.'),
});

interface Translation {
  job_id: string;
  status: string;
  source_file_id?: string;
  source_version?: number;
  source_language?: string;
  target_language?: string;
  failure?: { code?: string };
  result_files?: Array<{ file_id: string; version: number; path: string; is_temp?: boolean; role?: string }>;
}

type PendingRequest = {
  file?: string;
  source_language?: string;
  target_language: string;
  attachments: ReturnType<typeof userAttachmentBlocks>;
  uploaded?: Awaited<ReturnType<typeof uploadTranslationSource>>;
  uploadedAccount?: string;
  resuming?: boolean;
};

function jobPath(jobId: string) {
  if (!isJobId(jobId)) throw new Error('请输入任务卡片上的翻译任务 ID。');
  return '/api/v1/translations/' + jobId;
}

function isQueueId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
}

function cancellationReference({ queue_id, job_id }: { queue_id?: unknown; job_id?: unknown }) {
  if (isQueueId(queue_id) && job_id === undefined) return { queue_id };
  if (isJobId(job_id) && queue_id === undefined) return { job_id };
}

function toCard(result: Translation, site: string, accountLabel?: string): Card {
  jobPath(result.job_id);
  if (typeof result.status !== 'string' || !result.status) throw new Error('Cheso 未返回完整的任务状态。');
  const reportedStatus = result.status.toUpperCase();
  const status = reportedStatus === 'CANCELLED' ? 'CANCELED'
    : reportedStatus === 'CANCELLING' ? 'CANCELING' : reportedStatus;
  const files = (result.result_files ?? [])
    .filter(file => file.file_id && file.path && Number.isSafeInteger(file.version) && file.version > 0
      && !file.is_temp && !['blocks', 'image'].includes(file.role ?? ''))
    .sort((a, b) => Number(b.role === 'primary') - Number(a.role === 'primary'))
    .map(file => ({
      file_id: file.file_id,
      version: file.version,
      name: path.posix.basename(file.path),
      format: path.posix.extname(file.path).slice(1).toLowerCase(),
    }));
  return {
    status, site, job_id: result.job_id,
    ...(status === 'CANCELING' ? { cancel_requested: true } : {}),
    ...(result.target_language ? { target_language: result.target_language } : {}),
    ...(result.source_language ? { source_language: result.source_language } : {}),
    ...(result.failure?.code ? { failure_code: result.failure.code } : {}),
    ...(status === 'FAILED' && insufficientCredits(result.failure?.code) && accountLabel ? { account_label: accountLabel } : {}),
    ...(status === 'SUCCEEDED' ? { files } : {}),
  };
}

const output = {
  schema: {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      status: { type: 'string' as const, required: true },
      site: { type: 'string' as const, required: true },
      job_id: { type: 'string' as const },
      queue_id: { type: 'string' as const },
      cancel_requested: { type: 'boolean' as const },
      cancel_failed: { type: 'boolean' as const },
      retry_call_id: { type: 'string' as const },
      name: { type: 'string' as const },
      target_language: { type: 'string' as const },
      source_language: { type: 'string' as const },
      failure_code: { type: 'string' as const },
      account_label: { type: 'string' as const },
      user_code: { type: 'string' as const },
      verification_uri: { type: 'string' as const },
      files: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            file_id: { type: 'string' as const, required: true }, version: { type: 'number' as const, required: true },
            name: { type: 'string' as const, required: true }, format: { type: 'string' as const, required: true },
          },
        },
      },
    },
  } as const,
  render: (_args: unknown, card: Card) => renderCard(card),
};

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

export function apply(ctx: any, config: { baseUrl: string; token?: string }) {
  const base = httpUrl(config.baseUrl.trim()).origin;
  const auth = new ChesoAuthorization(ctx.credentials, base);
  const api = new ChesoApi(base, auth, () => config.token?.trim());
  const pending = new WeakMap<object, Map<string, PendingRequest>>();

  async function requestSession(id: unknown): Promise<TranslationSession | undefined> {
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id)) return;
    const live = ctx.get('sessions')?.get(id);
    if (live) return live;
    try {
      const resumed = await ctx.get('sessionController')?.resolveAgent(id);
      if (resumed?.error) throw new Error('DSH 暂时无法读取会话。');
      return resumed?.agent?.session;
    } catch (error) {
      ctx.logger?.warn?.('Could not open the translation session', error);
      throw error;
    }
  }

  function callbackAddress() {
    try {
      const root = ctx.get('webApp')?.getAdvertisedUrl() ?? ctx.get('webServer')?.getOrigin();
      if (!root) return;
      const url = httpUrl(root);
      if (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
        return new URL(CHESO_CALLBACK_PATH, url);
      }
    } catch {
      // DSH may not have advertised a listening address yet.
    }
  }

  async function login(signal: AbortSignal): Promise<Card> {
    try {
      await api.account(signal, true);
      queue.wake();
      return { status: 'signed_in', site: base };
    } catch (error) {
      if (!(error instanceof LoginRequired)) throw error;
    }
    const challenge = await auth.start(signal, callbackAddress()?.href);
    return {
      status: 'login_pending', site: base, verification_uri: challenge.verification_uri,
      ...(challenge.user_code ? { user_code: challenge.user_code } : {}),
    };
  }

  function translation(jobId: string, signal: AbortSignal, account?: string) {
    return api.request<Translation>(jobPath(jobId), { signal, account });
  }

  async function verifiedTranslation(jobId: string, account: string, signal: AbortSignal) {
    const result = await translation(jobId, signal, account);
    if (result.job_id !== jobId) throw new Error('Cheso 返回了不同的翻译任务。');
    return result;
  }

  // Both the queue and the DSH watcher check active jobs. Share one retry
  // budget so neither can bypass the other's backoff. A stopped check says
  // nothing about the translation's outcome and must not free its slot.
  const backoff = new Map<string, { retries: PollRetries; nextAt: number }>();
  async function remoteStatus(jobId: string, account: string, signal: AbortSignal): Promise<Card> {
    const key = account + '/' + jobId;
    try {
      const card = toCard(await verifiedTranslation(jobId, account, signal), base, api.accountLabel(account));
      backoff.delete(key);
      return card;
    } catch (error) {
      if (error instanceof LoginRequired || error instanceof FixedTokenRejected || error instanceof AccountChanged) {
        // The scheduler checks the current account before it can poll again.
        backoff.delete(key);
      } else if (!signal.aborted && (queue.tracks(jobId, account) || jobs.has(jobId))) {
        const retries = backoff.get(key)?.retries ?? new PollRetries();
        const delay = error instanceof ChesoApiError ? retries.next(error.status, error.retryAfter)
          : retries.next();
        if (delay !== undefined || queue.tracks(jobId, account)) {
          backoff.set(key, { retries, nextAt: delay === undefined ? Infinity : Date.now() + delay });
        } else backoff.delete(key);
      }
      throw error;
    }
  }

  async function backgroundStatus(jobId: string, account: string, signal: AbortSignal): Promise<PollResult> {
    const key = account + '/' + jobId;
    const remaining = (backoff.get(key)?.nextAt ?? 0) - Date.now();
    if (remaining > 0) return Number.isFinite(remaining) ? { retryIn: remaining } : undefined;
    try {
      return { card: await remoteStatus(jobId, account, signal) };
    } catch {
      const next = backoff.get(key)?.nextAt;
      return next && Number.isFinite(next) ? { retryIn: Math.max(1, next - Date.now()) } : undefined;
    }
  }

  async function cancelRemote(jobId: string, account: string, signal: AbortSignal): Promise<Card> {
    const path = jobPath(jobId) + '/cancel';
    let accepted: Partial<Translation> | undefined;
    try {
      accepted = await api.request<Partial<Translation>>(path, { signal, account, method: 'POST', allowEmpty: true });
    } catch (error) {
      if (error instanceof LoginRequired || error instanceof FixedTokenRejected || error instanceof AccountChanged) throw error;
      const latest = await remoteStatus(jobId, account, signal).catch(() => undefined);
      if (latest && (terminal(latest.status) || latest.cancel_requested)) return latest;
      throw error;
    }
    const acknowledgment = typeof accepted?.status === 'string' && accepted.status
      && (accepted.job_id === undefined || accepted.job_id === jobId)
      ? toCard({ ...accepted, job_id: jobId, status: accepted.status }, base, api.accountLabel(account)) : undefined;
    if (acknowledgment?.status === 'CANCELED') return acknowledgment;
    const latest = await remoteStatus(jobId, account, signal).catch(() => undefined);
    if (latest && terminal(latest.status)) return latest;
    if (!latest && accepted?.job_id === jobId && acknowledgment && terminal(acknowledgment.status)) return acknowledgment;
    return { ...(latest ?? { site: base, job_id: jobId, status: 'CANCELING' }), cancel_requested: true };
  }

  const cancellations = new Map<string, Promise<Card>>();
  const cancellationLifetime = new AbortController();
  function cancelSubmitted(jobId: string, account: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const key = JSON.stringify([account, jobId]);
    const existing = cancellations.get(key);
    if (existing) return existing;
    const operation = cancelRemote(jobId, account, cancellationLifetime.signal).then(card => {
      backoff.delete(account + '/' + jobId);
      queue.recordCancellation(card, account);
      jobs.observe(card);
      return card;
    }).finally(() => { cancellations.delete(key); });
    cancellations.set(key, operation);
    return operation;
  }

  const warn = (error: unknown) => ctx.logger?.warn?.('Cheso background tracking failed', error);
  const jobs: TranslationJobs = new TranslationJobs(
    () => ctx.get('jobs'), session => ctx.get('sessions')?.flush?.(session),
    async (id, account, signal) => {
      const result = await backgroundStatus(id, account, signal);
      return result && 'card' in result ? { card: queue.observe(result.card, account) } : result;
    },
    id => queue.stopSubmission(id), warn,
  );

  const queue = new TranslationQueue(base, signal => api.account(signal), async ({ name, ...body }, account, signal, onUnconfirmed) => {
    const result = await api.request<Translation>('/api/v1/translations/create', { signal, body, account, onUnconfirmed });
    return {
      ...toCard(result, base, api.accountLabel(account)), name, target_language: body.target_language,
      ...(body.source_language ? { source_language: body.source_language } : {}),
    };
  }, async (id, account, signal) => {
    if (jobs.has(id)) return;
    const result = await backgroundStatus(id, account, signal);
    if (result && 'card' in result) return result.card;
  }, cancelSubmitted, card => jobs.observe(card));
  ctx.effect(() => {
    queue.wake();
    return () => {
      queue.close();
      jobs.close();
      cancellationLifetime.abort();
    };
  });

  async function status(jobId: string, signal: AbortSignal, account?: string) {
    const owner = account ?? await api.account(signal);
    const result = queue.observe(await remoteStatus(jobId, owner, signal), owner);
    jobs.observe(result);
    return result;
  }

  function resumeTracking(session: TranslationSession, callId: string, card: Card, account: string) {
    try { jobs.start({ session, callId, rootCallId: callId }, card, account); }
    catch (error) { warn(error); }
  }

  async function restoredStatus(reference: { job_id?: string; queue_id?: string }, sessionId: unknown, signal: AbortSignal) {
    if (reference.job_id && (jobs.has(reference.job_id) || !sessionId)) return status(reference.job_id, signal);
    const session = await requestSession(sessionId);
    const match = session && await findTranslationResult(session, base, reference);
    const saved = match?.card;
    if (saved && (saved.status === 'CANCELED' || saved.status === 'FAILED' || saved.status === 'submission_failed')) return saved;
    const id = saved?.job_id ?? reference.job_id;
    if (!id) return;
    // Restore the binding before contacting Cheso, even if the account needs to sign in again.
    if (saved?.status === 'SUCCEEDED') {
      if (saved.files) return saved;
      // A failed file lookup must not undo a recorded success.
      try {
        const remote = await status(id, signal);
        if (remote.status === 'SUCCEEDED') return { ...saved, ...remote };
      } catch (error) {
        if (error instanceof LoginRequired || signal.aborted) throw error;
      }
      return saved;
    }
    if (reference.queue_id && saved?.job_id) return saved;
    const account = await api.account(signal);
    const card = { ...saved, ...await status(id, signal, account) };
    if (session && match && !terminal(match.card.status)) resumeTracking(session, match.callId, card, account);
    return card;
  }

  async function cancelTranslation(reference: NonNullable<ReturnType<typeof cancellationReference>>, signal: AbortSignal,
    session?: TranslationSession): Promise<QueueCancellation | undefined> {
    const queued = reference.queue_id ? queue.cancel(reference.queue_id, signal) : undefined;
    if (queued && (!queued.card.job_id || terminal(queued.card.status) || queued.card.cancel_requested)) return queued;
    const match = !queued && session && (!reference.job_id || !jobs.has(reference.job_id))
      ? await findTranslationResult(session, base, reference) : undefined;
    const recorded = match?.card;
    if (recorded && terminal(recorded.status)) return { canceled: recorded.status === 'CANCELED', card: recorded };
    const jobId = queued?.card.job_id ?? reference.job_id ?? recorded?.job_id;
    if (!jobId) return;
    const account = await api.account(signal);
    if (reference.queue_id && queue.get(reference.queue_id, account)?.status === 'account_paused') throw new AccountChanged();
    const resume = session && match && !jobs.has(jobId);
    const result = await cancelSubmitted(jobId, account, signal);
    const card = { ...recorded, ...queued?.card, ...result, cancel_failed: false };
    if (resume) resumeTracking(session, match.callId, card, account);
    return { canceled: result.status === 'CANCELED', card };
  }

  ctx.tools.register(defineTool({
    name: TOOL_CREATE,
    description: 'Translate a full research paper or document with Cheso (PDF, PNG, JPEG, WebP, Markdown or HTML). Use for requests such as “帮我翻译这个论文 <arXiv link>” or “translate this paper”. For a paper link, including an arXiv abstract page, first download the original PDF to the DSH workspace, then call this tool with its local path. The task card provides progress and the translated file.',
    parameters: {
      file: { type: 'string', description: 'Exact attachment name or actual local path of the original file, including a PDF downloaded to the DSH workspace. For a paper URL, pass the downloaded PDF path. Omit for the single attachment in the current user message.' },
      target_language: { type: 'string', enum: [...LANGUAGES], description: 'Required for new work. Use the requested language, or infer it from the conversation when clear, such as zh for a Chinese request to translate an English paper. Omit only when resuming with retry_call_id.' },
      source_language: { type: 'string', enum: [...LANGUAGES], description: 'Omit to detect the source language automatically.' },
      retry_call_id: { type: 'string', description: 'Pass only this value from the login_required result after the user has completed authorization and asks to continue.' },
    },
    output,
    async execute(args, exec): Promise<Card> {
      const session = exec.agent?.session;
      const saved = session ? pending.get(session) ?? new Map<string, PendingRequest>() : undefined;
      if (session && saved) pending.set(session, saved);
      const original = args.retry_call_id ? saved?.get(args.retry_call_id) : undefined;
      if (args.retry_call_id && !original) throw new Error('原请求已失效。请重新附加文件并指定目标语言。');
      if (original?.resuming) throw new Error('正在恢复这次翻译，请等待任务卡片更新。');
      const target = original?.target_language ?? args.target_language;
      if (!target || !LANGUAGES.some(language => language === target)) throw new Error('请选择支持的目标语言。');
      const request: PendingRequest = original ?? {
        file: args.file, source_language: args.source_language, target_language: target,
        attachments: userAttachmentBlocks(exec.agent),
      };
      const retryId = args.retry_call_id ?? exec.callId;
      request.resuming = true;
      let consumeRetry = false;
      try {
        const account = await api.account(exec.signal);
        const uploaded = request.uploadedAccount === account && request.uploaded ? request.uploaded
          : await uploadTranslationSource(ctx, api, request.file, exec, request.attachments, account);
        request.uploaded = uploaded;
        request.uploadedAccount = account;
        // A resumed request is consumed when the scheduler accepts it.
        consumeRetry = true;
        const card = await queue.enqueue({
          ...uploaded, target_language: request.target_language,
          ...(request.source_language ? { source_language: request.source_language } : {}),
        }, account, exec.signal, session?.id && exec.callId ? { sessionId: session.id, callId: exec.callId } : undefined);
        if (session && !terminal(card.status)) {
          try { jobs.start({ session, callId: exec.callId, rootCallId: exec.rootCallId }, card, account); }
          catch (error) {
            // Never risk an untraceable submission when the host rejects a background job.
            if (card.queue_id && queue.stopWaiting(card.queue_id)) {
              throw new Error('DSH 暂时无法接收更多后台任务，请稍后重新提交。', { cause: error });
            }
            warn(error);
          }
        }
        return card;
      } catch (error) {
        if (!(error instanceof LoginRequired)) throw error;
        consumeRetry = false;
        if (saved && retryId) {
          saved.set(retryId, request);
          if (saved.size > 16) {
            for (const [id, entry] of saved) {
              if (entry.resuming) continue;
              saved.delete(id);
              break;
            }
          }
        }
        return { status: 'login_required', site: base, ...(saved && retryId ? { retry_call_id: retryId } : {}) };
      } finally {
        request.resuming = false;
        if (consumeRetry && args.retry_call_id) saved?.delete(args.retry_call_id);
      }
    },
  }));

  ctx.tools.register(defineTool({
    name: TOOL_STATUS,
    description: 'Check a Cheso file translation by its existing task ID when the user asks. The card refreshes automatically during normal use.',
    parameters: { job_id: { type: 'string', required: true, description: 'The tlj_… ID from a translation card.' } },
    output,
    async execute({ job_id }, exec): Promise<Card> {
      try { return await status(String(job_id), exec.signal); }
      catch (error) {
        if (error instanceof LoginRequired) return { status: 'login_required', site: base, job_id };
        throw error;
      }
    },
  }));

  ctx.tools.register(defineTool({
    name: TOOL_LOGIN,
    description: 'Open the Cheso File Translator sign-in card when the user explicitly asks to connect it.',
    parameters: {},
    output,
    execute: (_args, exec) => login(exec.signal),
  }));

  ctx.tools.register(defineTool({
    name: TOOL_CANCEL,
    description: 'Cancel a Cheso file translation waiting in DSH or already submitted to Cheso. Call only when the user explicitly asks to cancel the identified request in this conversation. If the request is ambiguous, ask which file to cancel.',
    parameters: {
      queue_id: { type: 'string', description: 'The DSH queue ID from the matching translation result in this conversation. Pass either queue_id or job_id.' },
      job_id: { type: 'string', description: 'The Cheso job ID from the matching translation result or status lookup in this conversation. Pass either job_id or queue_id.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { status: { type: 'string', required: true }, name: { type: 'string' } },
      },
      render: (_args, result) => [{
        type: 'text', text: result.status === 'canceled'
          ? `已取消${result.name ? `「${result.name}」的` : ''}翻译。`
          : result.status === 'cancel_requested' ? '取消请求已受理，请在原任务卡片查看结果。'
            : '这条翻译未取消，请在原任务卡片查看当前状态。',
      }],
    },
    async execute(args, exec) {
      const reference = cancellationReference(args);
      if (!reference) throw new Error('请提供一个翻译队列 ID 或 Cheso 任务 ID。');
      const session = exec.agent?.session;
      const match = session && (await findTranslationResult(session, base, reference))?.card;
      if (!match) throw new Error('在当前对话里找不到对应的翻译请求。');
      const result = await cancelTranslation(reference, exec.signal, session);
      if (!result) throw new Error('找不到这条翻译请求。');
      const name = result.card.name ?? match.name;
      const status = result.canceled ? 'canceled' : result.card.cancel_requested ? 'cancel_requested' : 'not_canceled';
      return { status, ...(name ? { name } : {}) };
    },
  }));

  ctx.inject(['systemPrompt'], (promptCtx: any) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: 'cheso-translate:routing',
      order: promptCtx.systemPrompt.getSectionOrder('TOOLS_SDK'),
      text: [
        'Use cheso_translate_file for full-document translation, including “帮我翻译这个论文 https://arxiv.org/abs/<id>”, “翻译这篇论文” and “translate this paper”. An arXiv abstract-page link identifies the full paper by default. Handle requests limited to an abstract, excerpt, or summary directly in chat.',
        'For a paper URL, use the available tools to download the original PDF into the DSH working directory. From an arXiv abstract page, follow View PDF for the linked paper version. Once the PDF is saved, call cheso_translate_file with file set to the actual local PDF path and target_language set to the intended language. DSH asks for confirmation before uploading a local file.',
        'If the user supplied the original attachment or local file, use it directly. If given only a paper title or DOI, locate the matching original PDF and follow the same download-and-translate workflow. Ask the user to attach the original PDF if you cannot retrieve it. Ask which paper only if the match is ambiguous.',
        'Use the requested target language. When the target is implicit and clear, infer it from the conversation (for example, zh for a Chinese request to translate an English paper). Ask if unclear. Leave source_language unset for automatic detection. Make one call per original paper or file.',
        'When login is required, direct the user to the card. After authorization, resume only with its retry_call_id when asked. For a new translation, acknowledge briefly and direct the user to the card for progress and results. DSH submits waiting jobs automatically. Leave queued, accepted, and unconfirmed submissions to the existing card. Mention job IDs and raw statuses only on request. Check status only when asked or when identifying a job the user asks to cancel.',
        'If the user explicitly asks to cancel a translation, call cheso_translate_cancel with the queue_id or job_id of the matching file from this conversation and report the actual outcome. For a supplied job ID without a matching result, look it up with cheso_translate_status first. Ask which file only if the cancellation is ambiguous.',
      ].join('\n'),
    }), 'cheso-translate: routing');
  });

  ctx.inject(['webServer'], (webCtx: any) => {
    async function callback(request: IncomingMessage, response: ServerResponse) {
      const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
      if (request.method !== 'GET') {
        response.writeHead(405, headers).end();
        return;
      }
      const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
      if (!query.has('state')) {
        response.writeHead(400, headers).end();
        return;
      }
      const issuers = query.getAll('iss');
      const matches = issuers.length === 1 && issuers[0].replace(/\/+$/, '') === base;
      const result = matches ? await auth.completeBrowser(query).catch(() => 'callback_error') : 'issuer_mismatch';
      if (result === 'success') queue.wake();
      const location = new URL('/oauth/callback-result', base);
      location.searchParams.set('status', result === 'success' ? 'success' : 'failed');
      location.searchParams.set('client', 'dsh_cheso');
      if (result !== 'success') location.searchParams.set('reason', result);
      response.writeHead(303, { ...headers, location: location.href }).end();
    }
    webCtx.on('webserver/request', async (request: IncomingMessage, response: ServerResponse, next: () => Promise<void>) => {
      const address = callbackAddress();
      if (address && request.headers.host?.toLowerCase() === address.host
          && request.url?.split('?', 1)[0] === address.pathname) {
        await callback(request, response);
      } else {
        await next();
      }
    });
    webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path: '/' + CHESO_CALLBACK_PATH, handler: callback }));
  });

  ctx.inject(['connection'], (connectionCtx: any) => {
    connectionCtx.connection.fetch.register({
      path: SERVICE, methods: ['POST'], requestBody: 'buffered',
      async fetch(request: Request) {
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
          return json({ error: 'invalid_request' }, 415);
        }
        const data = await request.json().catch(() => null);
        // An aborted tool result has neither the site nor the queue ID. Only
        // look up the original in-memory entry, never dispatch a remote request.
        if (data?.action === 'recover-interrupted' && (data.site === undefined || data.site === base)) {
          if (typeof data.session_id !== 'string' || !data.session_id || typeof data.call_id !== 'string' || !data.call_id) {
            return json({ error: 'invalid_request' }, 400);
          }
          const card = queue.recover(data.session_id, data.call_id);
          return card ? json(card) : json({ error: 'queue_missing' }, 404);
        }
        if (!data || data.site !== base) return json({ error: 'unknown_site' }, 400);
        const signal = request.signal;
        try {
          switch (data.action) {
            case 'login':
              return json(await login(signal));
            case 'login-check':
              if (!api.usesFixedToken && !await auth.wait(4000, signal)) {
                return json({ site: base, status: 'login_pending' });
              }
              await api.account(signal, true);
              queue.wake();
              return json({ site: base, status: 'signed_in' });
            case 'status':
              if (!isJobId(data.job_id)) return json({ error: 'invalid_request' }, 400);
              return json(await restoredStatus({ job_id: data.job_id }, data.session_id, signal));
            case 'queue-status': {
              if (!isQueueId(data.queue_id)) return json({ error: 'invalid_request' }, 400);
              const card = queue.get(data.queue_id);
              if (!card) {
                const restored = await restoredStatus({ queue_id: data.queue_id }, data.session_id, signal);
                return restored ? json(restored) : json({ error: 'queue_missing' }, 404);
              }
              if (terminal(card.status)) return json(card);
              let account: string;
              try { account = await api.account(signal); }
              catch (error) {
                if (card.job_id) throw error;
                if (error instanceof LoginRequired) return json({ ...card, status: 'login_required' });
                if (error instanceof FixedTokenRejected) return json({ ...card, status: 'fixed_token_rejected' });
                throw error;
              }
              const scoped = queue.get(data.queue_id, account);
              queue.accountAvailable();
              if (!scoped?.job_id || scoped.status === 'account_paused' || terminal(scoped.status)) return json(scoped ?? card);
              return json({ ...scoped, ...await status(scoped.job_id, signal, account) });
            }
            case 'queue-cancel': {
              const reference = cancellationReference(data);
              if (!reference) return json({ error: 'invalid_request' }, 400);
              const result = await cancelTranslation(reference, signal, await requestSession(data.session_id));
              return result ? json(result) : json({ error: 'queue_missing' }, 404);
            }
            case 'queue-reconcile': {
              if (!isQueueId(data.queue_id) || !(data.job_id === undefined && data.no_job === true
                || isJobId(data.job_id) && data.no_job === undefined)) return json({ error: 'invalid_request' }, 400);
              const account = await api.account(signal);
              const job = data.job_id ? await verifiedTranslation(data.job_id, account, signal) : undefined;
              const card = queue.reconcile(data.queue_id, account, signal, job && {
                card: toCard(job, base, api.accountLabel(account)), sourceFileId: job.source_file_id, sourceVersion: job.source_version,
              });
              return card ? json(card) : json({ error: 'queue_missing' }, 404);
            }
            case 'download':
            case 'download-source':
            case 'preview':
            case 'preview-source': {
              const job = await translation(data.job_id, signal);
              const card = toCard(job, base);
              const result = card.files?.find(file => file.file_id === data.file_id && file.version === data.version);
              if (!result) return json({ error: 'unknown_result' }, 404);
              const source = data.action === 'preview-source' || data.action === 'download-source';
              const fileId = source ? job.source_file_id : result.file_id;
              const version = source ? job.source_version : result.version;
              if (!fileId || !version || !Number.isSafeInteger(version) || version < 1) {
                return json({ error: 'unknown_source' }, 404);
              }
              if (data.action === 'preview' || data.action === 'preview-source') {
                const grant = await api.previewSession(fileId, { version, signal });
                if (!grant.preview_session || grant.version !== version) {
                  return json({ error: 'preview_unavailable' }, 502);
                }
                return json({ preview_session: grant.preview_session, embed_url: base + '/embed/preview' });
              }
              const file = await api.request<{ attachment_url?: string; download_url?: string }>('/api/v1/files/download_url', {
                signal, body: { file_id: fileId, version },
              });
              const url = file.attachment_url ?? file.download_url;
              return url ? json({ url: httpUrl(url).href }) : json({ error: 'download_unavailable' }, 502);
            }
            default:
              return json({ error: 'invalid_request' }, 400);
          }
        } catch (error) {
          if (error instanceof LoginRequired) return json({ error: 'login_required' }, 401);
          if (error instanceof FixedTokenRejected) return json({ error: 'fixed_token_rejected' }, 401);
          if (error instanceof AccountChanged) return json({ error: 'account_paused' }, 409);
          if (error instanceof ChesoApiError && [403, 404, 429].includes(error.status)) {
            return json({ error: 'cheso_request_failed', retry_after: error.retryAfter }, error.status);
          }
          return json({ error: 'cheso_request_failed' }, 502);
        }
      },
    });
  });
}
