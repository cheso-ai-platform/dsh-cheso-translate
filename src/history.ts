import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { readSettlement, applySettlement } from './settlements';
import { TOOL_CREATE, TOOL_STATUS, readCard, type Card } from './protocol';

export type TranslationSession = NonNullable<ToolRunContext['agent']>['session'];
export type CardReference = Pick<Card, 'queue_id' | 'job_id'>;

export async function findTranslationResult(session: TranslationSession, site: string, reference: CardReference) {
  const surface = session.surface && new Set(session.surface.nodes);
  const events = session.readEvents ? await session.readEvents(session.inheritedEventCount)
    : session.snapshotEvents?.(session.inheritedEventCount);
  if (!events) return;
  const calls = new Set<string>();
  const cards = new Map<string, Card>();
  const settled = [];
  for (const event of events) {
    if (event.type === 'tool/call' && [TOOL_CREATE, TOOL_STATUS].includes(event.data.name)) calls.add(event.data.callId);
    const settlement = readSettlement(event, session.id);
    if (settlement) settled.push(settlement);
    if (event.type !== 'tool/result' || event.data.message.isError || !calls.has(event.data.message.source.callId)
        || surface && !surface.has(event.seq)) continue;
    const card = readCard(event.data.message);
    if (card?.site === site) cards.set(event.data.message.source.callId, card);
  }
  // A fast completion can precede the initial tool result.
  for (const { callId, data } of settled) {
    const card = cards.get(callId);
    if (card) applySettlement(card, data);
  }
  for (const [callId, card] of cards) {
    if (reference.queue_id ? card.queue_id === reference.queue_id : reference.job_id && card.job_id === reference.job_id) {
      return { card, callId };
    }
  }
}
