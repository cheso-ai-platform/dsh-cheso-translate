import { createHash, randomUUID } from 'node:crypto';
import { AccountChanged, ChesoApiError, FixedTokenRejected } from './api';
import { LoginRequired, type CredentialStore } from './auth';
import { terminal, type Card, type QueueCancellation } from './protocol';

const MAX_ACTIVE = 2;
const POLL_MS = 7000;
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
  account?: string;
  card: Card;
  input?: TranslationInput;
  retain: boolean;
  submittedAt?: number;
  cancelAfterSubmit?: true;
};

function waiting(entry: Entry) {
  return entry.input !== undefined && entry.submittedAt === undefined;
}

function active(entry: Entry) {
  return entry.card.job_id !== undefined && !terminal(entry.card.status);
}

function pendingWork(entry: Entry) {
  return entry.account !== undefined && (waiting(entry) || active(entry) && entry.cancelAfterSubmit === true);
}

function available(entries: Entry[], account: string) {
  return MAX_ACTIVE - entries.filter(entry => entry.account === account && (entry.submittedAt !== undefined || active(entry))).length;
}

function readEntries(record: { kind: string; payload?: unknown } | undefined): Entry[] {
  if (!record) return [];
  if (record.kind !== 'grant' || !Array.isArray(record.payload)) throw new Error('无法读取 DSH 翻译队列。');
  return record.payload as Entry[];
}

function queueCard(entry: Entry): Card {
  const stale = entry.card.status === 'submitting' && entry.submittedAt !== undefined
    && Date.now() - entry.submittedAt >= SUBMISSION_TIMEOUT_MS;
  return { ...entry.card, queue_id: entry.id, ...(stale ? { status: 'submission_unknown', cancel_requested: false } : {}) };
}

function settled(entry: Entry, card: Card): Entry {
  return { id: entry.id, ...(entry.account ? { account: entry.account } : {}), retain: entry.retain, card };
}

function cancelWaiting(entry: Entry): Entry {
  return settled(entry, { ...entry.card, status: 'CANCELED', cancel_requested: false });
}

export class TranslationQueue {
  private readonly key: string;
  private readonly lifetime = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private rerun = false;

  constructor(
    private readonly store: CredentialStore,
    private readonly site: string,
    private readonly currentAccount: (signal: AbortSignal) => Promise<string>,
    private readonly submit: (input: TranslationInput, account: string, signal: AbortSignal, onUnconfirmed: (value: boolean) => void) => Promise<Card>,
    private readonly status: (jobId: string, account: string, signal: AbortSignal) => Promise<Card>,
    private readonly cancelSubmitted: (jobId: string, account: string, signal: AbortSignal) => Promise<Card>,
  ) {
    this.key = 'cheso-translate/queue-' + createHash('sha256').update(site).digest('hex');
  }

  async enqueue(input: TranslationInput, account: string, signal: AbortSignal): Promise<Card> {
    await this.adoptKnownJobs(account, signal);
    const id = randomUUID();
    const entries = await this.update(entries => {
      signal.throwIfAborted();
      const start = available(entries, account) > 0 && !entries.some(entry => entry.account === account && waiting(entry));
      const { name, source_language, target_language } = input;
      const card = {
        status: start ? 'submitting' : 'waiting_submission', site: this.site, name, target_language,
        ...(source_language ? { source_language } : {}),
      };
      return [...entries, { id, account, card, input, retain: !start, ...(start ? { submittedAt: Date.now() } : {}) }];
    });
    const entry = entries.find(item => item.id === id)!;
    if (entry.submittedAt !== undefined) return this.send(entry, signal);
    this.wake();
    return { ...entry.card, queue_id: id };
  }

  async get(id: string, account?: string): Promise<Card | undefined> {
    const entry = readEntries(await this.store.readRecord(this.key)).find(item => item.id === id && item.retain);
    if (!entry) return;
    const card = queueCard(entry);
    if (!terminal(card.status) && account && entry.account && entry.account !== account) {
      return { ...card, status: 'account_paused', cancel_requested: false };
    }
    if (!entry.account && waiting(entry)) return { ...card, status: 'legacy_submission' };
    return card;
  }

  async resumeLegacy(id: string, account: string, signal: AbortSignal) {
    const updated = await this.replace(id, entry => {
      signal.throwIfAborted();
      if (entry.account || !waiting(entry)) throw new Error('这条翻译已经离开待恢复队列。');
      return { ...entry, account, card: { ...entry.card, status: 'waiting_submission' } };
    });
    if (updated) this.wake();
    return updated && queueCard(updated);
  }

  async reconcile(id: string, account: string, signal: AbortSignal, job?: {
    card: Card; sourceFileId?: string; sourceVersion?: number;
  }): Promise<Card | undefined> {
    const entries = await this.update(current => {
      signal.throwIfAborted();
      const index = current.findIndex(item => item.id === id && item.retain);
      const entry = current[index];
      if (!entry) return;
      if (entry.account && entry.account !== account) throw new AccountChanged();
      const card = queueCard(entry);
      if (job?.card.job_id && entry.card.job_id === job.card.job_id) return;
      if (card.status !== 'submission_unknown' || !entry.input) throw new Error('这条翻译无需核对提交结果。');
      const next = [...current];
      if (!job) next[index] = { ...cancelWaiting(entry), account };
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
          account, ...(cancelAfterSubmit ? { cancelAfterSubmit: true } : {}),
        };
      }
      return next;
    });
    const entry = entries.find(item => item.id === id && item.retain);
    if (!entry) return;
    this.wake();
    return queueCard(entry);
  }

  async cancel(id: string, signal: AbortSignal): Promise<QueueCancellation | undefined> {
    const entries = await this.update(current => {
      signal.throwIfAborted();
      const index = current.findIndex(item => item.id === id && item.retain);
      const entry = current[index];
      if (!entry) return;
      // The scheduler claims entries through the same record lock.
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

  async observe(card: Card, account: string): Promise<Card> {
    if (!card.job_id) return card;
    const entries = readEntries(await this.store.readRecord(this.key));
    const entry = entries.find(item => active(item) && item.card.job_id === card.job_id && (!item.account || item.account === account));
    if (!entry) return card;
    if (terminal(card.status)) {
      const updated = await this.update(current => this.complete(current, [card], account));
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

  async recordCancellation(card: Card, account: string) {
    if (!card.cancel_requested || terminal(card.status)) return this.observe(card, account);
    await this.update(current => {
      const index = current.findIndex(item => active(item) && item.card.job_id === card.job_id && (!item.account || item.account === account));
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

  close() {
    this.lifetime.abort();
    clearTimeout(this.timer);
  }

  private async update(change: (entries: Entry[]) => Entry[] | undefined): Promise<Entry[]> {
    const record = await this.store.modifyRecord(this.key, async current => {
      const entries = change(readEntries(current));
      return entries ? { kind: 'grant', payload: entries } : undefined;
    });
    return readEntries(record);
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay).unref();
  }

  private async tick() {
    this.running = true;
    let pollAgain = true;
    try {
      pollAgain = await this.advance();
    } catch {
      // Retry queue storage and status lookups without reissuing a claimed POST.
    } finally {
      this.running = false;
      const rerun = this.rerun;
      this.rerun = false;
      if (!this.lifetime.signal.aborted && (rerun || pollAgain)) this.schedule(rerun ? 0 : POLL_MS);
    }
  }

  private async advance() {
    const entries = readEntries(await this.store.readRecord(this.key));
    if (!entries.some(pendingWork)) return false;
    const signal = this.lifetime.signal;
    const account = await this.currentAccount(signal);
    const own = entries.filter(entry => entry.account === account);
    // A restart can occur after recording the job ID and before dispatching the cancellation.
    const cancellations = own.filter(entry => active(entry) && entry.cancelAfterSubmit);
    await Promise.allSettled(cancellations.map(entry => this.finishCancellation(entry)));
    if (!own.some(waiting)) return true;
    await this.adoptKnownJobs(account, signal);
    const latest = readEntries(await this.store.readRecord(this.key));
    const occupied = available(latest, account) <= 0 ? latest.filter(entry => entry.account === account && active(entry)) : [];
    const completed = (await Promise.all(occupied.map(async entry => {
      const id = entry.card.job_id!;
      const card = await this.status(id, account, signal).catch(() => undefined);
      return card?.job_id === id && terminal(card.status) ? card : undefined;
    }))).filter(card => card !== undefined);
    const claimed: Entry[] = [];
    const updated = await this.update(current => {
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

  private async adoptKnownJobs(account: string, signal: AbortSignal) {
    const legacy = readEntries(await this.store.readRecord(this.key)).filter(entry => !entry.account && active(entry));
    if (!legacy.length) return;
    const verified = new Map<string, Card>();
    await Promise.all(legacy.map(async entry => {
      const card = await this.status(entry.card.job_id!, account, signal).catch(() => undefined);
      if (card) verified.set(entry.id, card);
    }));
    if (verified.size) await this.update(entries => entries.flatMap(entry => {
      const result = !entry.account && active(entry) && verified.get(entry.id);
      if (!result) return [entry];
      if (terminal(result.status) && !entry.retain) return [];
      return [{ ...entry, account, card: { ...entry.card, ...result } }];
    }));
  }

  private complete(entries: Entry[], cards: Card[], account: string) {
    return entries.flatMap(entry => {
      const update = active(entry) && (!entry.account || entry.account === account) && cards.find(card => card.job_id === entry.card.job_id);
      if (!update) return [entry];
      return entry.retain ? [{ ...entry, card: { ...entry.card, ...update, cancel_requested: false } }] : [];
    });
  }

  private async send(entry: Entry, signal: AbortSignal): Promise<Card> {
    const account = entry.account!;
    let unconfirmed = false;
    let result: Card;
    try {
      result = await this.submit(entry.input!, account, AbortSignal.any([signal, this.lifetime.signal]), value => { unconfirmed = value; });
    } catch (error) {
      const rejected = error instanceof ChesoApiError && error.status !== 408
        && (error.status >= 400 && error.status < 500 || !!error.code && error.status < 500);
      if (unconfirmed && !rejected) {
        // A timed-out POST may have created a job. Keep its slot and never replay it automatically.
        const updated = await this.replace(entry.id, current => current.submittedAt !== entry.submittedAt ? current : ({
          ...current, retain: true, card: { ...current.card, status: 'submission_unknown', cancel_requested: false },
        }));
        return queueCard(updated!);
      }
      if (!entry.retain && !(error instanceof AccountChanged)) {
        await this.replace(entry.id, () => undefined);
        this.wake();
        throw error;
      }
      const status = error instanceof LoginRequired ? 'login_required'
        : error instanceof FixedTokenRejected ? 'fixed_token_rejected'
        : !unconfirmed || error instanceof ChesoApiError && error.status === 429 ? 'waiting_submission'
        : 'submission_failed';
      const updated = await this.replace(entry.id, current => {
        if (current.submittedAt !== entry.submittedAt) return current;
        if (current.card.cancel_requested) return cancelWaiting(current);
        return {
          ...settled(current, { ...current.card, status }), retain: true,
          ...(status !== 'submission_failed' ? { input: current.input! } : {}),
        };
      });
      if (!entry.retain || updated?.card.status === 'CANCELED') this.wake();
      return queueCard(updated!);
    }
    const done = terminal(result.status);
    const submitted = await this.replace(entry.id, current => {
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
      update = await this.cancelSubmitted(entry.card.job_id!, entry.account!, this.lifetime.signal);
    } catch (error) {
      if (this.lifetime.signal.aborted || error instanceof AccountChanged || error instanceof LoginRequired) return queueCard(entry);
      update = { cancel_requested: false, cancel_failed: true };
    }
    const updated = await this.replace(entry.id, current => {
      if (!active(current)) return current;
      const card = { ...current.card, ...update };
      return settled(current, terminal(card.status) ? { ...card, cancel_requested: false } : card);
    });
    if (updated && terminal(updated.card.status)) this.wake();
    return queueCard(updated ?? entry);
  }

  private async replace(id: string, change: (current: Entry) => Entry | undefined): Promise<Entry | undefined> {
    const updated = await this.update(entries => entries.flatMap(entry => {
      if (entry.id !== id) return [entry];
      const next = change(entry);
      return next ? [next] : [];
    }));
    return updated.find(entry => entry.id === id);
  }
}
