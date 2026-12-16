import { isJobId, terminal, type Card, type TranslationFile } from './protocol';

export const SUBMIT = 'cheso-submit';
export const TRACK = 'cheso-track';

export type Settlement = {
  owner: string; kind: string; toolCall?: { callId: string }; producerReported: boolean;
  cause: string; status: string; detail?: string;
};

// DSH persists JobOutcome.detail. Keep the readable status prefix and only
// include the fields needed to render the result. Grants and URLs are temporary.
export function settlementDetail(card: Card) {
  const state = terminal(card.status) ? card.status : card.job_id ? 'SUBMITTED' : 'REJECTED';
  const prefix = ['Cheso', card.job_id, state].filter(Boolean).join(' ');
  if (state === 'FAILED' && card.failure_code) {
    return prefix + ' ' + JSON.stringify({ failure_code: card.failure_code, account_label: card.account_label });
  }
  if (state !== 'SUCCEEDED' || !card.files) return prefix;
  const files = card.files.map(({ file_id, version, name, format }) => ({ file_id, version, name, format }));
  return prefix + ' ' + JSON.stringify({ files, source_language: card.source_language, target_language: card.target_language });
}

function isFile(file: TranslationFile | null): file is TranslationFile {
  return !!file && typeof file.file_id === 'string' && !!file.file_id && Number.isSafeInteger(file.version)
    && file.version > 0 && typeof file.name === 'string' && typeof file.format === 'string';
}

function restoreDetails(card: Card, json: string) {
  try {
    const result = JSON.parse(json);
    if (card.status === 'FAILED' && typeof result?.failure_code === 'string') {
      card.failure_code = result.failure_code;
      if (typeof result.account_label === 'string') card.account_label = result.account_label;
    }
    if (card.status !== 'SUCCEEDED' || !Array.isArray(result?.files) || !result.files.every(isFile)) return;
    card.files = result.files;
    if (typeof result.source_language === 'string') card.source_language = result.source_language;
    if (typeof result.target_language === 'string') card.target_language = result.target_language;
  } catch {
    // An incomplete file list can still be looked up by the recorded ID.
  }
}

export function readSettlement(event: { type: string; data: unknown }, sessionId: string) {
  if (event.type !== 'job/settled') return;
  const data = event.data as Settlement;
  if (data?.owner === sessionId && (data.kind === SUBMIT || data.kind === TRACK)
      && data.producerReported && data.toolCall?.callId && typeof data.detail === 'string') {
    // A host stop isn't a remote cancellation. A dispatched submission can
    // still return its real job ID while DSH waits for the producer to stop.
    if (data.cause === 'teardown' && !(data.kind === SUBMIT && data.detail.startsWith('Cheso tlj_'))) return;
    return { callId: data.toolCall.callId, data };
  }
}

export function applySettlement(card: Card, data: Settlement) {
  if (terminal(card.status) || !data.detail) return;
  // Killed jobs can carry a DSH-supplied reason after a semicolon.
  const match = /^Cheso (?:(tlj_[a-z0-9_-]+) )?([A-Z]+)(?: (\{.*\})|;.*)?$/i.exec(data.detail);
  if (!match) return;
  const [, id, state, json] = match;
  if (data.kind === SUBMIT && card.queue_id && !card.job_id && !id) {
    if (state === 'CANCELED' && data.status === 'killed') card.status = 'CANCELED';
    if (state === 'REJECTED' && data.status === 'failed') card.status = 'submission_failed';
    return;
  }
  if (!isJobId(id) || (card.job_id ? card.job_id !== id : data.kind !== SUBMIT || !card.queue_id)) return;
  if (state === 'SUBMITTED' && data.kind === SUBMIT && data.status === 'completed') card.status = 'QUEUED';
  else if (terminal(state) && data.status === (state === 'CANCELED' ? 'killed' : state === 'FAILED' ? 'failed' : 'completed')) {
    card.status = state;
    card.cancel_requested = false;
    if (json) restoreDetails(card, json);
  } else return;
  card.job_id = id;
}
