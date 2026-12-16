import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import en from '../../locale/en.json';
import zh from '../../locale/zh.json';
import styles from './card.css';
import { isEmbedFormat } from '../embed-format';
import { POLL_MS, PollRetries } from '../polling';
import {
  SERVICE, TOOL_CREATE, TOOL_LOGIN, TOOL_STATUS, httpUrl, insufficientCredits, isJobId, ongoing, readCard, terminal,
  type Card, type QueueCancellation, type TranslationFile,
} from '../protocol';

import { FileIcon } from './file-icon';
import { restoreResult, sessionResults } from './session-results';
import { TURN_CARDS, translationTurnDefinition, type TurnCards } from './turn-cards';

export const inject = ['sessions', 'slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'uiConversation'];

const NAMESPACE = 'dsh-cheso-translate';
const TAB_ID = NAMESPACE + '-preview';
const RESOURCE = 'dsh-resource://cheso-translation/';

type Key = keyof typeof en.messages;
type Translate = (key: Key) => string;
type ResultRef = Pick<Card, 'site'> & { job_id: string; file: TranslationFile };
const STATUS_LABELS = new Map<string, Key>([
  ['QUEUED', 'queued'], ['RUNNING', 'running'], ['SUCCEEDED', 'done'], ['FAILED', 'failed'], ['CANCELED', 'canceled'],
  ['CANCELING', 'cancelPending'],
  ['waiting_submission', 'waitingSubmission'], ['submitting', 'submitting'], ['submission_unknown', 'submissionUnknown'],
  ['submission_failed', 'submissionFailed'], ['fixed_token_rejected', 'tokenRejected'], ['queue_missing', 'queueMissing'],
  ['account_paused', 'accountPaused'],
]);

function FileLabel({ name, format, detail }: { name: string; format?: string; detail?: string }) {
  const extension = format || name.match(/\.([a-z0-9]+)$/i)?.[1];
  return <div className="ct-file">
    {extension && <FileIcon format={extension} />}
    <div className="ct-file-copy">
      <span className="ct-file-name" title={name}>{name}</span>
      {detail && <span className="ct-meta">{detail}</span>}
    </div>
  </div>;
}

function Status({ state, children }: { state: 'active' | 'done' | 'error' | 'idle'; children: string }) {
  return <span className="ct-status" data-state={state} role={state === 'error' ? 'alert' : 'status'}>
    <span className="ct-status-mark" aria-hidden="true" />{children}
  </span>;
}

function languageName(language: string, locale: string): string {
  const code = language === 'zh' ? 'zh-Hans' : language;
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? language;
  } catch {
    return language;
  }
}

function isVisibleResultFile(file: TranslationFile): boolean {
  return file.name.toLowerCase() !== 'translation-report.json';
}

class RequestError extends Error {
  constructor(readonly code?: string, readonly status?: number, readonly retryAfter?: number) {
    super(code ?? 'cheso_request_failed');
  }
}

async function callHost<T>(site: string | undefined, action: string, fields: object = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch(SERVICE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({ site, action, ...fields }),
    signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new RequestError(body?.error, response.status, body?.retry_after);
  return body as T;
}

async function callForCard<T>({ site, queue_id, job_id }: Pick<Card, 'site' | 'queue_id' | 'job_id'>,
  action: 'status' | 'cancel', sessionId?: string, signal?: AbortSignal): Promise<T> {
  const scope = sessionId ? { session_id: sessionId } : {};
  if (queue_id && !job_id) {
    return callHost<T>(site, action === 'status' ? 'queue-status' : 'queue-cancel', { queue_id, ...scope }, signal);
  }
  return callHost<T>(site, action === 'status' ? 'status' : 'queue-cancel', { job_id, ...scope }, signal);
}

function authorizeUrl(card: Card) {
  try {
    if (!card.verification_uri) return;
    const url = httpUrl(card.verification_uri);
    return url.origin === httpUrl(card.site).origin ? url.href : undefined;
  } catch {
    return;
  }
}

function Login({ card, t, onConnected }: { card: Card; t: Translate; onConnected?: () => void }) {
  const [challenge, setChallenge] = useState(card);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Key>();
  const url = authorizeUrl(challenge);
  async function authorize(action: 'login' | 'login-check') {
    setError(undefined);
    setBusy(true);
    try {
      const result = await callHost<Card>(card.site, action);
      setChallenge({ ...challenge, ...result });
      if (result.status === 'signed_in') onConnected?.();
      else if (action === 'login-check') setError('loginFailed');
    } catch (cause) {
      setError(cause instanceof RequestError && cause.code === 'fixed_token_rejected' ? 'tokenRejected' : 'loginFailed');
    } finally {
      setBusy(false);
    }
  }
  if (challenge.status === 'signed_in') return <span role="status">{t(card.retry_call_id ? 'retryHint' : 'signedIn')}</span>;
  return <>
    <span className="ct-meta">{t('site')} · {card.site}</span>
    {url && <span className="ct-meta">{t('loginHint')} {challenge.user_code && <code>{challenge.user_code}</code>}</span>}
    <div className="ct-actions">
      {url && <a className="ct-action ct-action--primary" href={url} target="_blank" rel="noreferrer">{t('authorize')}</a>}
      {url && <button type="button" className="ct-action" disabled={busy} onClick={() => void authorize('login-check')}>{t('checkLogin')}</button>}
      <button type="button" className={url ? "ct-action ct-action--link" : "ct-action ct-action--primary"} disabled={busy} onClick={() => void authorize('login')}>{t('connect')}</button>
    </div>
    {error && <span role="alert" className="ct-meta">{t(error)}</span>}
  </>;
}

function topUpUrl(site: string) {
  try {
    return new URL('/agent/subscribe', httpUrl(site)).href;
  } catch {
    return;
  }
}

function failureMessage({ failure_code: code, account_label, site }: Card, t: Translate) {
  if (typeof code !== 'string') return;
  const value = code.trim();
  if (insufficientCredits(value)) {
    const url = topUpUrl(site);
    return <span className="ct-credits">
      {typeof account_label === 'string' && account_label && <span>{t('chesoAccount')} <bdi>{account_label}</bdi></span>}
      <span>{t('insufficientCredits')}
        {url && <a className="ct-top-up" href={url} target="_blank" rel="noreferrer">{t('topUp')}</a>}
      </span>
    </span>;
  }
  if (/password|encrypted/i.test(value)) return t('password');
  if (/limit|too[_ -]?(large|many)/i.test(value)) return t('tooLarge');
  if (/unsupported|invalid[_ -]?format/i.test(value)) return t('unsupported');
  return value;
}

function OpenInCheso({ result, t, className }: { result: ResultRef; t: Translate; className: string }) {
  const { site, file } = result;
  const page = new URL('/assets/' + encodeURIComponent(file.file_id), httpUrl(site));
  page.search = new URLSearchParams({
    version: String(file.version), utm_source: 'dsh', utm_medium: 'plugin', utm_campaign: NAMESPACE,
  }).toString();
  return <a className={className} href={page.href} target="_blank" rel="noreferrer">{t('open')}</a>;
}

function downloadLink(url: string, name = '') {
  const link = document.createElement('a');
  link.href = httpUrl(url).href;
  link.rel = 'noreferrer';
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

function ResultActions({ result, featured, t, openPreview }: {
  result: ResultRef; featured: boolean; t: Translate; openPreview: (result: ResultRef) => void;
}) {
  const { site, job_id, file } = result;
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState(false);

  async function download() {
    setDownloading(true);
    setError(false);
    try {
      const { url } = await callHost<{ url: string }>(site, 'download', { job_id, file_id: file.file_id, version: file.version });
      downloadLink(url, file.name);
    } catch {
      setError(true);
    } finally {
      setDownloading(false);
    }
  }

  const canPreview = isEmbedFormat(file.format);
  return <div className={featured ? "ct-result ct-result--featured" : "ct-result"}>
    {!featured && <FileLabel name={file.name} format={file.format} />}
    <div className="ct-actions">
      {canPreview && <button type="button" className="ct-action ct-action--primary" onClick={() => openPreview(result)}>{t('preview')}</button>}
      <button type="button" className={canPreview ? 'ct-action' : 'ct-action ct-action--primary'} disabled={downloading} onClick={() => void download()}>{t('download')}</button>
      <OpenInCheso result={result} t={t} className="ct-action ct-action--link" />
    </div>
    {error && <span className="ct-meta" role="alert">{t('downloadFailed')}</span>}
  </div>;
}

function waitingForSubmission(status: string) {
  return ['waiting_submission', 'submitting', 'fixed_token_rejected'].includes(status);
}

function tracking(status: string, local = false) {
  return ongoing(status) || waitingForSubmission(status) || status === 'account_paused'
    || local && ['login_required', 'submission_unknown'].includes(status);
}

function mergeCard(previous: Card, update: Card): Card {
  if (previous === update) return previous;
  if (update.status === 'queue_missing') return expireQueue(previous);
  const keepStatus = terminal(previous.status) && (tracking(update.status, !!update.queue_id && !update.job_id) || update.status === 'login_required')
    || previous.status === 'queue_missing' && !update.job_id && tracking(update.status, true)
    || !!previous.job_id && waitingForSubmission(update.status)
    || previous.status === 'RUNNING' && update.status === 'QUEUED';
  const status = keepStatus ? previous.status : update.status;
  return { ...previous, ...update, status, ...(terminal(status) ? { cancel_requested: false, cancel_failed: false } : {}) };
}

function expireQueue(card: Card): Card {
  if (card.job_id || terminal(card.status)) return card;
  return { ...card, status: 'queue_missing', cancel_requested: false, cancel_failed: false };
}

function QueueRecovery({ card, t, onUpdate }: { card: Card; t: Translate; onUpdate: (card: Card) => void }) {
  const [job, setJob] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Key>();
  const [confirmRelease, setConfirmRelease] = useState(false);
  async function recover(fields: { job_id: string } | { no_job: true }) {
    setBusy(true);
    setError(undefined);
    try {
      const updated = await callHost<Card>(card.site, 'queue-reconcile', { queue_id: card.queue_id, ...fields });
      onUpdate(updated);
    } catch (error) {
      if (error instanceof RequestError && error.code === 'queue_missing') onUpdate(expireQueue(card));
      else setError(error instanceof RequestError && error.code === 'account_paused' ? 'accountPaused' : 'recoveryFailed');
    } finally {
      setBusy(false);
    }
  }

  return <div className="ct-recovery">
    <form className="ct-actions" onSubmit={event => { event.preventDefault(); void recover({ job_id: job.trim() }); }}>
      <input className="ct-recovery-input" aria-label={t('recoveryJobId')} placeholder="tlj_…" required
        value={job} onChange={event => setJob(event.target.value)} disabled={busy} />
      <button type="submit" className="ct-action" disabled={busy || !job.trim()}>{t('linkJob')}</button>
    </form>
    <div className="ct-actions">
      {confirmRelease ? <>
        <span className="ct-meta">{t('releaseConfirmation')}</span>
        <button type="button" className="ct-action" disabled={busy} onClick={() => void recover({ no_job: true })}>{t('confirmRelease')}</button>
        <button type="button" className="ct-action" disabled={busy} onClick={() => setConfirmRelease(false)}>{t('back')}</button>
      </> : <button type="button" className="ct-action ct-action--link" disabled={busy} onClick={() => setConfirmRelease(true)}>{t('releaseSlot')}</button>}
    </div>
    {error && <span role="alert" className="ct-meta">{t(error)}</span>}
  </div>;
}

type CardProps = { t: Translate; locale: string; openPreview: (result: ResultRef) => void; sessionId?: string };

function InterruptedCard({ callId, ...props }: CardProps & { callId: string }) {
  const { sessionId, t } = props;
  const [card, setCard] = useState<Card>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    setFailed(false);
    void callHost<Card>(undefined, 'recover-interrupted', { session_id: sessionId, call_id: callId }, controller.signal)
      .then(result => { if (!controller.signal.aborted) setCard(result); })
      .catch(error => {
        // Interruptions during upload have no queue entry.
        if (!controller.signal.aborted && error.code !== 'queue_missing') setFailed(true);
      });
    return () => controller.abort();
  }, [sessionId, callId, attempt]);
  if (card) return <TranslationCard initial={card} {...props} />;
  return failed ? <button type="button" className="ct-action" onClick={() => setAttempt(value => value + 1)}>{t('refresh')}</button> : null;
}

function TranslationCard({ initial, t, locale, openPreview, sessionId }: CardProps & { initial: Card }) {
  const [card, setCard] = useState(() => initial);
  const [pollError, setPollError] = useState<Key>();
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<Key>();
  const [refresh, setRefresh] = useState(0);
  const { job_id, queue_id, site, status } = card;
  const local = !!queue_id && !job_id;
  const missingFiles = status === 'SUCCEEDED' && !!job_id && card.files === undefined;
  const active = tracking(status, local) || missingFiles;

  useEffect(() => {
    setCard(previous => mergeCard(previous, initial));
  }, [initial]);

  useEffect(() => {
    if ((!job_id && !queue_id) || !active) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    let delay = POLL_MS;
    let retries = new PollRetries();
    const retry = (error?: RequestError) => {
      const next = retries.next(error?.status, error?.retryAfter);
      if (next === undefined) controller.abort();
      else delay = next;
    };
    const poll = async () => {
      try {
        if (document.hidden) return;
        const update = await callForCard<Card>({ site, queue_id, job_id }, 'status', sessionId, controller.signal);
        if (controller.signal.aborted) return;
        setCard(previous => tracking(previous.status, local) || missingFiles ? mergeCard(previous, update) : previous);
        if (update.status === 'SUCCEEDED' && update.files === undefined) {
          setPollError('filesUnavailable');
          retry();
          return;
        }
        setPollError(undefined);
        delay = POLL_MS;
        retries = new PollRetries();
        if (!tracking(update.status, local) || update.status === 'fixed_token_rejected') {
          controller.abort();
          return;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof RequestError && error.code === 'login_required') {
          setCard(previous => tracking(previous.status, local) || missingFiles ? { ...previous, status: 'login_required' } : previous);
          controller.abort();
          return;
        }
        if (error instanceof RequestError && error.code === 'queue_missing') {
          setCard(expireQueue);
          controller.abort();
          return;
        }
        setPollError(error instanceof RequestError && error.code === 'fixed_token_rejected' ? 'tokenRejected' : 'statusFailed');
        retry(error instanceof RequestError ? error : undefined);
      } finally {
        if (!controller.signal.aborted) timeout = setTimeout(poll, delay);
      }
    };
    timeout = setTimeout(poll, refresh || local || missingFiles ? 0 : 1500 + Math.random() * 500);
    return () => { controller.abort(); clearTimeout(timeout); };
  }, [active, job_id, local, missingFiles, queue_id, refresh, site, sessionId]);

  async function cancel() {
    if ((!job_id && !queue_id) || canceling || card.cancel_requested) return;
    setCanceling(true);
    setCancelError(undefined);
    try {
      const result = await callForCard<QueueCancellation>(card, 'cancel', sessionId);
      setCard(previous => mergeCard(previous, result.card));
      if (!result.canceled && !result.card.cancel_requested) setCancelError('cancelTooLate');
    } catch (error) {
      if (error instanceof RequestError && error.code === 'queue_missing') setCard(expireQueue);
      else setCancelError('cancelFailed');
    } finally {
      setCanceling(false);
    }
  }

  const canCancel = !card.cancel_requested && (job_id && (ongoing(status) || status === 'login_required')
    || local && ['waiting_submission', 'submitting', 'login_required', 'fixed_token_rejected', 'account_paused'].includes(status));
  const cancellationError = card.cancel_requested ? undefined : cancelError ?? (card.cancel_failed ? 'cancelFailed' : undefined);
  const cancellation = status !== 'CANCELED' && (canCancel || cancellationError) && <div className="ct-actions">
    {canCancel && <button type="button" className="ct-action" disabled={canceling} onClick={cancel}>{t('cancelSubmission')}</button>}
    {cancellationError && <span role="alert" className="ct-meta">{t(cancellationError)}</span>}
  </div>;

  if (['login_required', 'login_pending', 'signed_in'].includes(status)) {
    return <div className="dsh-cheso-translate-card">
      <FileLabel name={card.name ?? t('title')} />
      <Login card={card} t={t} onConnected={job_id || queue_id ? () => {
        if (job_id) setCard(previous => ({ ...previous, status: 'QUEUED' }));
        setRefresh(value => value + 1);
      } : undefined} />
      {cancellation}
    </div>;
  }
  const done = status === 'SUCCEEDED';
  const failed = status === 'FAILED';
  const files = done && job_id ? (card.files ?? []).filter(isVisibleResultFile) : [];
  const [translation] = files;
  const statusKey = card.cancel_requested && !terminal(status) ? 'cancelPending' : STATUS_LABELS.get(status) ?? 'statusFailed';
  const hasError = failed || ['submission_unknown', 'submission_failed', 'fixed_token_rejected', 'queue_missing'].includes(status);
  const failure = failed ? failureMessage(card, t) : undefined;
  const target = card.target_language && languageName(card.target_language, locale);
  const detail = target && (card.source_language ? `${languageName(card.source_language, locale)} → ${target}` : target);
  return <div className="dsh-cheso-translate-card">
    <header className="ct-header">
      <FileLabel name={translation?.name || card.name || t('title')} format={translation?.format} detail={detail} />
      <Status state={hasError ? 'error' : done ? 'done' : active ? 'active' : 'idle'}>{t(statusKey)}</Status>
    </header>
    {failure && <span className="ct-meta">{failure}</span>}
    {cancellation}
    {status === 'queue_missing' && <span className="ct-meta">{t('resubmitHint')}</span>}
    {queue_id && status === 'submission_unknown' && <QueueRecovery card={card} t={t}
      onUpdate={update => setCard(previous => mergeCard(previous, update))} />}
    {active && pollError && <div className="ct-actions">
      <span role="alert" className="ct-meta">{t(pollError)}</span>
      <button type="button" className="ct-action" onClick={() => setRefresh(value => value + 1)}>{t('refresh')}</button>
    </div>}
    {job_id && files.map((file, index) => <ResultActions key={file.file_id + ':' + file.version}
      result={{ job_id, site, file }} featured={index === 0} t={t} openPreview={openPreview} />)}
    {done && !translation && !missingFiles && <span className="ct-meta">{t('empty')}</span>}
  </div>;
}

function savedResult(address: string): ResultRef | undefined {
  if (!address.startsWith(RESOURCE)) return;
  try {
    const [site, job_id, file_id, version, name, format] = JSON.parse(decodeURIComponent(address.slice(RESOURCE.length)));
    if (typeof site !== 'string' || httpUrl(site).origin !== site || !isJobId(job_id)
        || typeof file_id !== 'string' || !Number.isSafeInteger(version) || version < 1
        || typeof name !== 'string' || typeof format !== 'string') return;
    return { site, job_id, file: { file_id, version, name, format } };
  } catch { return; }
}

function previewFailure(error: unknown): Key {
  if (error instanceof RequestError) {
    if (error.code === 'login_required' || error.code === 'fixed_token_rejected') return 'sourceLoginRequired';
    if (error.status === 403) return 'sourceForbidden';
    if (error.status === 404) return 'sourceUnavailable';
  }
  return 'sourcePreviewError';
}

function SourcePreviewFailure({ failure, result, t, retry }: {
  failure: Key; result: ResultRef; t: Translate; retry: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Key>();
  async function download() {
    setMessage(undefined);
    setBusy(true);
    try {
      const { site, job_id, file } = result;
      const { url } = await callHost<{ url: string }>(site, 'download-source', {
        job_id, file_id: file.file_id, version: file.version,
      });
      downloadLink(url);
    } catch (error) {
      const reason = previewFailure(error);
      setMessage(reason === 'sourcePreviewError' ? 'downloadFailed' : reason);
    } finally {
      setBusy(false);
    }
  }
  return <div className="ct-preview-feedback">
    <div role="alert">{t(failure)}</div>
    <div className="ct-preview-actions">
      <button type="button" className="ct-action" onClick={retry}>{t('retryPreview')}</button>
      {failure !== 'sourceUnavailable' && failure !== 'sourceForbidden' && failure !== 'sourceLoginRequired'
        && <button type="button" className="ct-action" disabled={busy} onClick={() => void download()}>{t('downloadSource')}</button>}
    </div>
    {message && <div role="alert">{t(message)}</div>}
  </div>;
}

function PreviewFailure({ failure, t, retry }: { failure: Key; t: Translate; retry: () => void }) {
  return <div className="ct-preview-feedback">
    <div role="alert">{t(failure)}</div>
    <div className="ct-preview-actions">
      <button type="button" className="ct-action" onClick={retry}>{t('retryPreview')}</button>
    </div>
  </div>;
}

function Preview({
  result,
  t,
  source = false,
}: {
  result: ResultRef;
  t: Translate;
  source?: boolean;
}) {
  const [embed, setEmbed] = useState<string>();
  const [failure, setFailure] = useState<Key>();
  const [attempt, setAttempt] = useState(0);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const { site, job_id, file } = result;

  useEffect(() => {
    let grant: { preview_session: string; embed_url: string } | undefined;
    const controller = new AbortController();

    async function load(renew = false) {
      try {
        const next = await callHost<typeof grant>(site, source ? 'preview-source' : 'preview',
          { job_id, file_id: file.file_id, version: file.version }, controller.signal);
        if (controller.signal.aborted) return;
        if (!next?.preview_session || httpUrl(next.embed_url).origin !== httpUrl(site).origin) throw new Error('invalid_grant');
        grant = next;
        if (renew) send();
        else setEmbed(next.embed_url);
      } catch (error) {
        if (!controller.signal.aborted) {
          const reason = previewFailure(error);
          setFailure(source || reason === 'sourceLoginRequired' ? reason : 'previewError');
        }
      }
    }
    function send() {
      if (grant) {
        frame.current?.contentWindow?.postMessage(
          {
            type: 'cheso.preview.load',
            preview_session: grant.preview_session,
          },
          httpUrl(grant.embed_url).origin,
        );
      }
    }
    let renewed = false;
    let ready = false;
    const failRenderer = () => setFailure(previous => previous ?? (source ? 'sourceRendererError' : 'previewError'));
    const deadline = setTimeout(() => { if (!ready) failRenderer(); }, 25_000);
    function receive(event: MessageEvent) {
      if (!grant || event.source !== frame.current?.contentWindow || event.origin !== httpUrl(grant.embed_url).origin) return;
      if (event.data?.type === 'cheso.preview.ready') {
        ready = true;
        send();
      } else if (event.data?.type === 'cheso.preview.expired' && !renewed) {
        renewed = true;
        void load(true);
      } else if (['cheso.preview.error', 'cheso.preview.expired'].includes(event.data?.type)) {
        failRenderer();
      }
    }

    window.addEventListener('message', receive);
    void load();
    return () => {
      controller.abort();
      clearTimeout(deadline);
      window.removeEventListener('message', receive);
    };
  }, [attempt, file.file_id, file.version, job_id, site, source]);

  if (failure && source) return <SourcePreviewFailure failure={failure} result={result} t={t} retry={() => {
    setFailure(undefined);
    setEmbed(undefined);
    setAttempt(value => value + 1);
  }} />;
  if (failure) return <PreviewFailure failure={failure} t={t} retry={() => {
    setFailure(undefined);
    setEmbed(undefined);
    setAttempt(value => value + 1);
  }} />;
  if (!embed) return <p className="ct-preview-loading" role="status">{t('previewLoading')}</p>;
  return <iframe ref={frame} title={source ? t('source') : file.name} src={embed}
    referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
    style={{ display: 'block', width: '100%', height: '100%', border: 0 }} />;
}

function PreviewPanel({ result, t }: { result: ResultRef; t: Translate }) {
  const [compare, setCompare] = useState(true);
  return <div className="dsh-cheso-translate-preview">
    <header className="ct-preview-header">
      <span className="ct-preview-name" title={result.file.name}>{result.file.name}</span>
      <div className="ct-preview-actions">
        <button type="button" className="ct-action" onClick={() => setCompare(value => !value)}>
          {t(compare ? 'translatedOnly' : 'compare')}
        </button>
        <OpenInCheso result={result} t={t} className="ct-action" />
      </div>
    </header>
    <div className="ct-preview-content" data-compare={compare}>
      {compare && <section className="ct-preview-pane" aria-label={t('source')}>
        <div className="ct-preview-viewport"><Preview result={result} t={t} source /></div>
      </section>}
      <section className="ct-preview-pane" aria-label={t('translated')}>
        <div className="ct-preview-viewport"><Preview result={result} t={t} /></div>
      </section>
    </div>
  </div>;
}

export function apply(ctx: any) {
  const t: Translate = ctx.locale.bind(NAMESPACE);
  ctx.effect(() => ctx.locale.register(NAMESPACE, { en: en.messages, zh: zh.messages }));
  ctx.effect(() => {
    const sheet = document.createElement('style');
    sheet.dataset.plugin = NAMESPACE;
    sheet.textContent = styles;
    document.head.append(sheet);
    return () => sheet.remove();
  });
  function openPreview(result: ResultRef) {
    const { site, job_id, file: { file_id, version, name, format } } = result;
    const address = RESOURCE + encodeURIComponent(JSON.stringify([site, job_id, file_id, version, name, format]));
    ctx.sidebarRight.openResource(address, { kind: TAB_ID, params: result });
  }
  const locale = () => ctx.locale.getLocale?.().active || document.documentElement.lang || 'en';
  ctx.uiConversation.events.register(translationTurnDefinition);
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: TURN_CARDS, locale: NAMESPACE,
  }, ({ turn, t, sessionId }: { turn: { data: ReadonlyMap<string, TurnCards> }; t: Translate; sessionId?: string }) => {
    const cards = turn.data.get(TURN_CARDS);
    const source = cards?.size && sessionId ? ctx.sessions?.binding(sessionId)?.eventSource : undefined;
    const store = sessionResults(source, sessionId);
    const results = useSyncExternalStore(store.subscribe, store.getSnapshot);
    if (!cards?.size) return null;
    const props = { t, locale: locale(), openPreview, sessionId };
    return Array.from(cards, ([key, { callId, card }]) => card
      ? <TranslationCard key={key} initial={restoreResult(card, results.get(callId))} {...props} />
      : <InterruptedCard key={sessionId + ':' + key} callId={callId} {...props} />);
  }));

  for (const tool of [TOOL_CREATE, TOOL_STATUS, TOOL_LOGIN]) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview', key: tool, locale: NAMESPACE,
    }, ({ phase, block, t }: any) => {
      if (phase !== 'result') return <div className="dsh-cheso-translate-card"><Status state="active">{t('preparing')}</Status></div>;
      if (block?.isError) return <div className="dsh-cheso-translate-card" role="alert">
        <Status state="error">{t('failed')}</Status>
        <span className="ct-meta">{block.error?.message ?? block.content?.find((item: any) => item.type === 'text')?.text}</span>
      </div>;
      const card = readCard(block);
      // Persisted jobs belong to the turn tail, outside the collapsible tool group.
      return card && !card.job_id && !card.queue_id
        ? <TranslationCard initial={card} t={t} locale={locale()} openPreview={openPreview} /> : null;
    }));
  }
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID, kind: TAB_ID, patterns: [RESOURCE + '**'], keepMounted: true,
    title: (address: string) => savedResult(address)?.file.name ?? t('preview'),
  }));
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NAMESPACE,
  }, ({ useTabInfo, t }: any) => {
    const { address, params } = useTabInfo().tab.navigation;
    const result = (params as ResultRef | undefined) ?? savedResult(address);
    return result ? <PreviewPanel key={address} result={result} t={t} /> : <p role="alert">{t('previewError')}</p>;
  }));
}
