export const SERVICE = '/api/cheso-translate';
export const CARD_MARKER = '[cheso-translate-card]';
export const TOOL_CREATE = 'cheso_translate_file';
export const TOOL_STATUS = 'cheso_translate_status';
export const TOOL_LOGIN = 'cheso_translate_login';
export const TOOL_CANCEL = 'cheso_translate_cancel';

export const LANGUAGES = ['zh', 'zh-Hant', 'en', 'ko', 'ja', 'es', 'fr', 'ar', 'ru', 'pt', 'de', 'th'] as const;

export interface TranslationFile {
  file_id: string;
  version: number;
  name: string;
  format: string;
}

export interface Card {
  status: string;
  site: string;
  job_id?: string;
  queue_id?: string;
  cancel_requested?: boolean;
  cancel_failed?: boolean;
  retry_call_id?: string;
  name?: string;
  source_language?: string;
  target_language?: string;
  failure_code?: string;
  account_label?: string;
  files?: TranslationFile[];
  verification_uri?: string;
  user_code?: string;
}

export interface QueueCancellation {
  canceled: boolean;
  card: Card;
}

export function renderCard(card: Card) {
  const summary = card.status === 'login_required'
    ? card.retry_call_id ? '请用户通过卡片连接 Cheso 账号。用户要求继续时，传 retry_call_id 恢复原请求。' : '请用户通过卡片连接 Cheso 账号，再查询任务。'
    : card.status === 'CANCELED' ? '翻译已取消。'
      : card.cancel_requested ? '取消请求已受理，请在原任务卡片查看结果。'
        : card.job_id ? `Cheso 翻译任务 ${card.job_id}：${card.status}。在任务卡片查看进度和结果。`
          : card.status === 'waiting_submission' ? '文件已加入 DSH 翻译队列。有空余名额时会自动提交，请在任务卡片查看进度。'
            : card.status === 'submission_unknown' ? 'Cheso 暂未确认收到提交。请在任务卡片查看状态，避免重复提交。'
              : `Cheso 账号：${card.status}。请通过卡片完成授权。`;
  return [{ type: 'text' as const, text: `${summary}\n${CARD_MARKER}${JSON.stringify(card)}` }];
}

export function readCard(block: { content?: readonly unknown[] } | undefined): Card | undefined {
  for (const part of block?.content ?? []) {
    if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'text'
        || !('text' in part) || typeof part.text !== 'string') continue;
    const line = part.text.split('\n').reverse().find(value => value.startsWith(CARD_MARKER));
    if (!line) continue;
    try {
      const card: Partial<Card> | null = JSON.parse(line.slice(CARD_MARKER.length));
      if (typeof card?.site === 'string' && typeof card.status === 'string') return card as Card;
    } catch {
      return;
    }
  }
}

export function ongoing(status: string) {
  return status === 'QUEUED' || status === 'RUNNING' || status === 'CANCELING';
}

export function terminal(status: string) {
  return status === 'SUCCEEDED' || status === 'FAILED' || status === 'CANCELED';
}

export function insufficientCredits(code?: string) {
  return typeof code === 'string' && code.trim().toUpperCase() === 'INSUFFICIENT_CREDITS';
}

export function isJobId(id: unknown): id is string {
  return typeof id === 'string' && /^tlj_[a-z0-9_-]+$/i.test(id);
}

export function httpUrl(raw: string) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('无效的 Cheso 地址。');
  }
  return url;
}
