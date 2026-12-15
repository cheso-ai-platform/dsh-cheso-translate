import { ongoing, type Card, type TranslationFile } from '../protocol';

function key(site: string, jobId: string) {
  return 'dsh-cheso-translate.completed.v1:' + JSON.stringify([site, jobId]);
}

function isResultFile(file: TranslationFile | null): file is TranslationFile {
  return !!file && typeof file.file_id === 'string' && typeof file.name === 'string'
    && typeof file.format === 'string' && Number.isSafeInteger(file.version) && file.version > 0;
}

export function restoreCompletion(initial: Card): Card {
  if (!initial.job_id || !ongoing(initial.status)) return initial;
  try {
    const saved: Pick<Card, 'files' | 'source_language' | 'target_language'> | null =
      JSON.parse(localStorage.getItem(key(initial.site, initial.job_id)) ?? 'null');
    if (!Array.isArray(saved?.files) || !saved.files.length || !saved.files.every(isResultFile)) return initial;
    return {
      ...initial,
      status: 'SUCCEEDED',
      files: saved.files,
      ...(typeof saved.source_language === 'string' ? { source_language: saved.source_language } : {}),
      ...(typeof saved.target_language === 'string' ? { target_language: saved.target_language } : {}),
    };
  } catch {
    return initial;
  }
}

export function rememberCompletion(card: Card) {
  if (card.status !== 'SUCCEEDED' || !card.job_id || !card.files?.length) return;
  try {
    // Preview and download still obtain a fresh grant from the host.
    const { files, source_language, target_language } = card;
    localStorage.setItem(key(card.site, card.job_id), JSON.stringify({ files, source_language, target_language }));
  } catch {
    // The task can still be restored from the host when storage is unavailable.
  }
}
