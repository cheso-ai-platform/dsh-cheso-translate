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
  files?: TranslationFile[];
  verification_uri?: string;
  user_code?: string;
}

export interface QueueCancellation {
  canceled: boolean;
  card: Card;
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

export function httpUrl(raw: string) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('无效的 Cheso 地址。');
  }
  return url;
}
