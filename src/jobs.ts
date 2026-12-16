import type { TranslationSession } from './history';
import { POLL_MS } from './polling';
import { terminal, type Card } from './protocol';
import { SUBMIT, TRACK, settlementDetail } from './settlements';

type Outcome = { status: 'completed' | 'killed' | 'failed'; detail: string };
export type PollResult = { card: Card } | { retryIn: number } | undefined;
type Origin = { session: TranslationSession; callId: string; rootCallId: string };
type Registry = {
  start(spec: {
    kind: string; owner: string; label: string; toolCall: { callId: string; rootCallId: string };
    run(): { done: Promise<Outcome>; cancel(): void };
  }): string;
  wait(id: string, timeout: number, owner: string): Promise<{ status: string }>;
  remove(id: string, owner: string): void;
};

type Watch = {
  stopping?: boolean;
  finish(card?: Card): void;
  refresh?(): void;
};

function outcome(card?: Card): Outcome {
  if (!card) return { status: 'failed', detail: 'Cheso tracking interrupted' };
  const status = card.status === 'CANCELED' ? 'killed'
    : ['FAILED', 'submission_failed'].includes(card.status) ? 'failed' : 'completed';
  return { status, detail: settlementDetail(card) };
}

export class TranslationJobs {
  private readonly watches = new Map<string, Watch>();
  private readonly lifetime = new AbortController();

  constructor(
    private readonly registry: () => Registry | undefined,
    private readonly flush: (session: TranslationSession) => Promise<unknown>,
    private readonly poll: (id: string, account: string, signal: AbortSignal) => Promise<PollResult>,
    private readonly stopSubmission: (id: string) => 'canceled' | 'submitting' | 'inactive',
    private readonly warn: (error: unknown) => void,
  ) {}

  observe(card: Card) {
    if (card.queue_id) {
      const submission = this.watches.get(card.queue_id);
      if (card.job_id || terminal(card.status) || card.status === 'submission_failed') submission?.finish(card);
      else if (submission?.stopping && card.status === 'submission_unknown') submission.finish();
    }
    if (!card.job_id) return;
    const watch = this.watches.get(card.job_id);
    if (terminal(card.status)) watch?.finish(card);
    else watch?.refresh?.();
  }

  close() {
    this.lifetime.abort();
    for (const watch of this.watches.values()) watch.finish();
  }

  has(id: string) { return this.watches.has(id); }

  start(origin: Origin, card: Card, account: string) {
    const jobs = this.registry();
    const { session, callId, rootCallId } = origin;
    const key = card.job_id ?? card.queue_id;
    if (!jobs || !session.id || !callId || !key || this.has(key) || this.lifetime.signal.aborted) return;
    const kind = card.job_id ? TRACK : SUBMIT;
    let resolve!: (outcome: Outcome) => void;
    const done = new Promise<Outcome>(accept => { resolve = accept; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let accepted: Card | undefined;
    const watch: Watch = {
      finish: update => {
        if (this.watches.get(key) !== watch) return;
        this.watches.delete(key);
        clearTimeout(timer);
        if (kind === SUBMIT && !watch.stopping && update?.job_id && !terminal(update.status)) accepted = update;
        resolve(outcome(update));
      },
    };
    // An open card already polls Cheso. Only take over if it stops polling.
    if (kind === TRACK) {
      const schedule = (delay: number) => {
        if (this.watches.get(key) !== watch) return;
        clearTimeout(timer);
        timer = setTimeout(async () => {
          try {
            const result = await this.poll(key, account, this.lifetime.signal);
            if (this.watches.get(key) !== watch) return;
            if (!result) watch.finish();
            else if ('retryIn' in result) schedule(result.retryIn);
            else this.observe(result.card);
          } catch (error) {
            this.warn(error);
            watch.finish();
          }
        }, delay).unref();
      };
      watch.refresh = () => schedule(POLL_MS + 1500);
    }
    const id = jobs.start({
      kind, owner: session.id, toolCall: { callId, rootCallId: rootCallId ?? callId },
      label: (kind === TRACK ? 'Cheso 翻译进度 · ' : 'Cheso 等待提交 · ') + (card.name ?? key).replace(/[\r\n]/g, ' '),
      run: () => ({
        done,
        cancel: () => {
          // Host teardown stops observation. It must never cancel an accepted remote translation.
          if (watch.stopping) return;
          watch.stopping = true;
          const state = kind === SUBMIT && this.stopSubmission(key);
          if (state === 'submitting') return;
          watch.finish(state === 'canceled' ? { ...card, status: 'CANCELED' } : undefined);
        },
      }),
    });
    this.watches.set(key, watch);
    if (terminal(card.status)) watch.finish(card);
    else watch.refresh?.();

    // A live waiter consumes the completion notice, avoiding a new model turn.
    const collect = async () => {
      while (true) {
        const result = await jobs.wait(id, 86_400_000, session.id);
        if (result.status !== 'running' && result.status !== 'stopping') break;
      }
      if (accepted) {
        try { this.start(origin, accepted, account); } catch (error) { this.warn(error); }
      }
      try { await this.flush(session); }
      finally { jobs.remove(id, session.id); }
    };
    void collect().catch(this.warn);
  }
}
