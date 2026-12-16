import { randomUUID } from 'node:crypto';
import { AccountChanged, ChesoApiError, FixedTokenRejected } from './api';
import { LoginRequired } from './auth';
import { POLL_MS, PollRetries } from './polling';
import { terminal, type Card, type QueueCancellation } from './protocol';

const MAX_CONCURRENT_TRANSLATIONS = 2;
const SUBMISSION_TIMEOUT_MS = 90_000;

export type TranslationInput = {
  file_id: string;
  version: number;
  name: string;
  target_language: string;
  source_language?: string;
};

type Entry = {
  id: string;
  origin?: { sessionId: string; callId: string };
  account: string;
  card: Card;
  input?: TranslationInput;
  retain: boolean;
  submittedAt?: number;
  cancelAfterSubmit?: true;
  stopAfterAttempt?: true;
};

function waiting(entry: Entry) {
  return entry.input !== undefined && entry.submittedAt === undefined;
}

function active(entry: Entry) {
  return entry.card.job_id !== undefined && !terminal(entry.card.status);
}

function pendingWork(entry: Entry) {
  return waiting(entry) || active(entry) && entry.cancelAfterSubmit === true;
}

function available(entries: Entry[], account: string) {
  return MAX_CONCURRENT_TRANSLATIONS - entries.filter(entry => entry.account === account && (entry.submittedAt !== undefined || active(entry))).length;
}

function queueCard(entry: Entry): Card {
  const stale = entry.card.status === 'submitting' && entry.submittedAt !== undefined
    && Date.now() - entry.submittedAt >= SUBMISSION_TIMEOUT_MS;
  return { ...entry.card, queue_id: entry.id, ...(stale ? { status: 'submission_unknown', cancel_requested: false } : {}) };
}

function settled(entry: Entry, card: Card): Entry {
  return { id: entry.id, origin: entry.origin, account: entry.account, retain: entry.retain, card };
}

function cancelWaiting(entry: Entry): Entry {
  return settled(entry, { ...entry.card, status: 'CANCELED', cancel_requested: false });
}

export class TranslationQueue {
  private entries: Entry[] = [];
  private readonly lifetime = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private rerun = false;
  private accountRetries?: PollRetries;

  constructor(
    private readonly site: string,
    private readonly currentAccount: (signal: AbortSignal) => Promise<string>,
    private readonly submit: (input: TranslationInput, account: string, signal: AbortSignal, onUnconfirmed: (value: boolean) => void) => Promise<Card>,
    private readonly status: (jobId: string, account: string, signal: AbortSignal) => Promise<Card | undefined>,
    private readonly cancelSubmitted: (jobId: string, account: string, signal: AbortSignal) => Promise<Card>,
    private readonly onChange: (card: Card) => void,
  ) {}

  async enqueue(input: TranslationInput, account: string, signal: AbortSignal, origin?: Entry['origin']): Promise<Card> {
    const id = randomUUID();
    const entries = this.update(entries => {
      signal.throwIfAborted();
      const start = available(entries, account) > 0 && !entries.some(entry => entry.account === account && waiting(entry));
      const { name, source_language, target_language } = input;
      const card = {
        status: start ? 'submitting' : 'waiting_submission', site: this.site, name, target_language,
        ...(source_language ? { source_language } : {}),
      };
      return [...entries, { id, origin, account, card, input, retain: !start, ...(start ? { submittedAt: Date.now() } : {}) }];
    });
    const entry = entries.find(item => item.id === id)!;
    if (entry.submittedAt !== undefined) return this.send(entry, signal);
    this.wake();
    return { ...entry.card, queue_id: id };
  }

  // DSH can replace the returned card with an abort error even after enqueue resolves.
  recover(sessionId: string, callId: string) {
    const entry = this.entries.find(item => item.origin?.sessionId === sessionId && item.origin.callId === callId);
    return entry && (entry.retain ? queueCard(entry) : entry.card);
  }

  tracks(id: string, account: string) {
    return this.entries.some(entry => entry.account === account && entry.card.job_id === id && active(entry));
  }

  get(id: string, account?: string): Card | undefined {
    const entry = this.entries.find(item => item.id === id && item.retain);
    if (!entry) return;
    const card = queueCard(entry);
    if (!terminal(card.status) && account && entry.account !== account) {
      return { ...card, status: 'account_paused', cancel_requested: false };
    }
    return card;
  }

  reconcile(id: string, account: string, signal: AbortSignal, job?: {
    card: Card; sourceFileId?: string; sourceVersion?: number;
  }): Card | undefined {
    const entries = this.update(current => {
      signal.throwIfAborted();
      const index = current.findIndex(item => item.id === id && item.retain);
      const entry = current[index];
      if (!entry) return;
      if (entry.account !== account) throw new AccountChanged();
      const card = queueCard(entry);
      if (job?.card.job_id && entry.card.job_id === job.card.job_id) return;
      if (card.status !== 'submission_unknown' || !entry.input) throw new Error('这条翻译无需核对提交结果。');
      const next = [...current];
      if (!job) next[index] = cancelWaiting(entry);
      else {
        const { input } = entry;
        if (!job.card.job_id || job.sourceFileId !== input.file_id || job.sourceVersion !== input.version
            || job.card.target_language !== input.target_language
            || input.source_language && job.card.source_language !== input.source_language) {
          throw new Error('该 Cheso 任务的原文件版本或翻译语言与队列请求不一致。');
        }
        if (current.some(item => item.id !== id && item.card.job_id === job.card.job_id)) {
          throw new Error('该 Cheso 任务已关联另一条翻译请求。');
        }
        const cancelAfterSubmit = entry.cancelAfterSubmit && !terminal(job.card.status) && !job.card.cancel_requested;
        next[index] = {
          ...settled(entry, { ...entry.card, ...job.card, ...(cancelAfterSubmit ? { cancel_requested: true } : {}) }),
          ...(cancelAfterSubmit ? { cancelAfterSubmit: true } : {}),
        };
      }
      return next;
    });
    const entry = entries.find(item => item.id === id && item.retain);
    if (!entry) return;
    this.wake();
    return queueCard(entry);
  }

  stopWaiting(id: string) {
    const entry = this.entries.find(item => item.id === id);
    if (!entry || !waiting(entry)) return false;
    this.replace(id, () => undefined);
    return true;
  }

  stopSubmission(id: string) {
    if (this.stopWaiting(id)) return 'canceled';
    const entry = this.entries.find(item => item.id === id);
    if (entry?.card.status !== 'submitting') return 'inactive';
    // Keep the dispatched POST alive, but don't retry it if Cheso rejects it.
    this.replace(id, current => ({ ...current, stopAfterAttempt: true }));
    return 'submitting';
  }

  cancel(id: string, signal: AbortSignal): QueueCancellation | undefined {
    const entries = this.update(current => {
      signal.throwIfAborted();
      const index = current.findIndex(item => item.id === id && item.retain);
      const entry = current[index];
      if (!entry) return;
      const next = [...current];
      if (waiting(entry)) next[index] = cancelWaiting(entry);
      else if (queueCard(entry).status === 'submitting' && !entry.card.cancel_requested) {
        next[index] = { ...entry, cancelAfterSubmit: true, card: { ...entry.card, cancel_requested: true } };
      } else return;
      return next;
    });
    const entry = entries.find(item => item.id === id && item.retain);
    if (!entry) return;
    return { canceled: entry.card.status === 'CANCELED', card: queueCard(entry) };
  }

  observe(card: Card, account: string): Card {
    if (!card.job_id) return card;
    const entries = this.entries;
    const entry = entries.find(item => active(item) && item.card.job_id === card.job_id && item.account === account);
    if (!entry) return card;
    if (terminal(card.status)) {
      const updated = this.update(current => this.complete(current, [card], account));
      if (updated.some(waiting)) this.wake();
      return card;
    }
    const { cancel_requested, cancel_failed } = entry.card;
    return {
      ...card,
      ...(cancel_requested !== undefined && !card.cancel_requested ? { cancel_requested } : {}),
      ...(cancel_failed !== undefined ? { cancel_failed } : {}),
    };
  }

  recordCancellation(card: Card, account: string) {
    if (!card.cancel_requested || terminal(card.status)) return this.observe(card, account);
    this.update(current => {
      const index = current.findIndex(item => active(item) && item.card.job_id === card.job_id && item.account === account);
      if (index < 0) return;
      const next = [...current];
      const entry = next[index];
      next[index] = { ...entry, card: { ...entry.card, cancel_requested: true, cancel_failed: false } };
      return next;
    });
  }

  wake() {
    if (this.lifetime.signal.aborted) return;
    if (this.running) this.rerun = true;
    else this.schedule(0);
  }

  accountAvailable() {
    if (this.accountRetries && !this.timer && !this.running) this.wake();
  }

  close() {
    this.lifetime.abort();
    clearTimeout(this.timer);
  }

  private update(change: (entries: Entry[]) => Entry[] | undefined): Entry[] {
    const before = this.entries;
    const next = change(before);
    if (!next || next === before) return before;
    this.entries = next;
    // Publish after committing, including delayed acceptance and local cancellation.
    const previous = new Set(before);
    for (const entry of next) {
      if (entry.retain && !previous.has(entry)) this.onChange(queueCard(entry));
    }
    return this.entries;
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay).unref();
  }

  private async tick() {
    this.timer = undefined;
    this.running = true;
    let delay: number | undefined;
    try {
      if (await this.advance()) delay = POLL_MS;
    } catch (error) {
      const retries = this.accountRetries ??= new PollRetries();
      if (!(error instanceof LoginRequired || error instanceof FixedTokenRejected)) {
        delay = error instanceof ChesoApiError ? retries.next(error.status, error.retryAfter) : retries.next();
      }
    } finally {
      this.running = false;
      if (this.rerun) delay = 0;
      this.rerun = false;
      if (!this.lifetime.signal.aborted && delay !== undefined) this.schedule(delay);
    }
  }

  private async advance() {
    const entries = this.entries;
    if (!entries.some(pendingWork)) return false;
    const signal = this.lifetime.signal;
    const account = await this.currentAccount(signal);
    this.accountRetries = undefined;
    const own = entries.filter(entry => entry.account === account);
    const cancellations = own.filter(entry => active(entry) && entry.cancelAfterSubmit);
    await Promise.allSettled(cancellations.map(entry => this.finishCancellation(entry)));
    if (!own.some(waiting)) return true;
    const latest = this.entries;
    const occupied = available(latest, account) <= 0 ? latest.filter(entry => entry.account === account && active(entry)) : [];
    const completed = (await Promise.all(occupied.map(async entry => {
      const id = entry.card.job_id!;
      const card = await this.status(id, account, signal).catch(() => undefined);
      return card?.job_id === id && terminal(card.status) ? card : undefined;
    }))).filter(card => card !== undefined);
    const claimed: Entry[] = [];
    const updated = this.update(current => {
      signal.throwIfAborted();
      const refreshed = completed.length ? this.complete(current, completed, account) : current;
      let free = available(refreshed, account);
      const next = refreshed.map(entry => {
        if (free <= 0 || entry.account !== account || !waiting(entry)) return entry;
        free--;
        const submitting = { ...entry, card: { ...entry.card, status: 'submitting' }, submittedAt: Date.now() };
        claimed.push(submitting);
        return submitting;
      });
      return completed.length || claimed.length ? next : undefined;
    });
    await Promise.allSettled(claimed.map(entry => this.send(entry, signal)));
    return claimed.length > 0 || updated.some(pendingWork);
  }

  private complete(entries: Entry[], cards: Card[], account: string) {
    return entries.flatMap(entry => {
      const update = active(entry) && entry.account === account && cards.find(card => card.job_id === entry.card.job_id);
      if (!update) return [entry];
      const completed = { ...entry, card: { ...entry.card, ...update, cancel_requested: false } };
      if (entry.retain) return [completed];
      this.onChange(completed.card);
      return [];
    });
  }

  private async send(entry: Entry, signal: AbortSignal): Promise<Card> {
    const account = entry.account;
    let unconfirmed = false;
    let result: Card;
    try {
      result = await this.submit(entry.input!, account, AbortSignal.any([signal, this.lifetime.signal]), value => { unconfirmed = value; });
    } catch (error) {
      const rejected = error instanceof ChesoApiError && error.status !== 408
        && (error.status >= 400 && error.status < 500 || !!error.code && error.status < 500);
      if (unconfirmed && !rejected) {
        // A timed-out POST may have created a job. Keep its slot and never replay it automatically.
        const updated = this.replace(entry.id, current => current.submittedAt !== entry.submittedAt ? current : ({
          ...current, retain: true, card: { ...current.card, status: 'submission_unknown', cancel_requested: false },
        }));
        return queueCard(updated!);
      }
      if (!entry.retain && !(error instanceof AccountChanged)) {
        this.replace(entry.id, () => undefined);
        this.wake();
        throw error;
      }
      const status = error instanceof LoginRequired ? 'login_required'
        : error instanceof FixedTokenRejected ? 'fixed_token_rejected'
        : !unconfirmed || error instanceof ChesoApiError && error.status === 429 ? 'waiting_submission'
        : 'submission_failed';
      const updated = this.replace(entry.id, current => {
        if (current.submittedAt !== entry.submittedAt) return current;
        if (current.card.cancel_requested || current.stopAfterAttempt) return cancelWaiting(current);
        return {
          ...settled(current, { ...current.card, status }), retain: true,
          ...(status !== 'submission_failed' ? { input: current.input! } : {}),
        };
      });
      if (!entry.retain || updated?.card.status === 'CANCELED') this.wake();
      return queueCard(updated!);
    }
    const done = terminal(result.status);
    const submitted = this.replace(entry.id, current => {
      if (current.submittedAt !== entry.submittedAt) return current;
      if (!current.retain && done) return;
      const card = { ...current.card, ...result, ...(done ? { cancel_requested: false } : {}) };
      return { ...settled(current, card), ...(!done && current.cancelAfterSubmit ? { cancelAfterSubmit: true } : {}) };
    });
    if (!submitted) {
      this.wake();
      return { ...entry.card, ...result };
    }
    if (submitted.cancelAfterSubmit) return this.finishCancellation(submitted);
    return submitted.retain ? queueCard(submitted) : submitted.card;
  }

  private async finishCancellation(entry: Entry): Promise<Card> {
    let update: Partial<Card>;
    try {
      update = await this.cancelSubmitted(entry.card.job_id!, entry.account, this.lifetime.signal);
    } catch (error) {
      if (this.lifetime.signal.aborted || error instanceof AccountChanged || error instanceof LoginRequired) return queueCard(entry);
      update = { cancel_requested: false, cancel_failed: true };
    }
    const updated = this.replace(entry.id, current => {
      if (!active(current)) return current;
      const card = { ...current.card, ...update };
      return settled(current, terminal(card.status) ? { ...card, cancel_requested: false } : card);
    });
    if (updated && terminal(updated.card.status)) this.wake();
    return queueCard(updated ?? entry);
  }

  private replace(id: string, change: (current: Entry) => Entry | undefined): Entry | undefined {
    const updated = this.update(entries => entries.flatMap(entry => {
      if (entry.id !== id) return [entry];
      const next = change(entry);
      return next ? [next] : [];
    }));
    return updated.find(entry => entry.id === id);
  }
}
