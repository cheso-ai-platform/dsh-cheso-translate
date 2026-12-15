import { TOOL_CREATE, TOOL_STATUS, readCard, type Card } from '../protocol';

export const TURN_CARDS = 'cheso-translate-turn-cards';
export type TurnCards = ReadonlyMap<string, Card>;

type ToolResult = { source: { callId: string }; isError?: boolean; content: readonly unknown[] };
type TimelineEvent =
  | { type: 'turn/start'; data: { turn: number } }
  | { type: 'tool/call'; data: { turn: number; callId: string; name: string } }
  | { type: 'tool/result'; surfaceOp?: string; data: { turn: number; message: ToolResult } }
  | { type: 'other' };

interface TurnState {
  calls: ReadonlySet<string>;
  cards: TurnCards;
}

// Derive the card from durable tool events so the same job survives transcript replay.
export const translationTurnDefinition = {
  kind: TURN_CARDS,
  match(event: TimelineEvent) {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' };
    if (event.type === 'tool/call' && [TOOL_CREATE, TOOL_STATUS].includes(event.data.name)) {
      return { id: String(event.data.turn), role: 'update' };
    }
    if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const card = readCard(event.data.message);
      if (card?.queue_id || card?.job_id) return { id: String(event.data.turn), role: 'update' };
    }
    return null;
  },
  start(): TurnState {
    return { calls: new Set(), cards: new Map() };
  },
  update({ state }: { state: TurnState }, { event }: { event: TimelineEvent }): TurnState {
    if (event.type === 'tool/call') {
      return { ...state, calls: new Set(state.calls).add(event.data.callId) };
    }
    if (event.type !== 'tool/result') return state;
    const { message } = event.data;
    if (message.isError || !state.calls.has(message.source.callId)) return state;
    const card = readCard(message);
    if (!card || !(card.queue_id || card.job_id)) return state;
    const key = JSON.stringify([card.site, card.queue_id ?? card.job_id]);
    return { ...state, cards: new Map(state.cards).set(key, { ...state.cards.get(key), ...card }) };
  },
  buildLocationData({ id, state }: { id: string; state?: TurnState }, scope: string,
    previous: { value: TurnCards } | null,
  ) {
    if (scope !== 'turn' || !state?.cards.size) return null;
    if (previous?.value === state.cards) return previous;
    return { kind: 'turn', turn: Number(id), key: TURN_CARDS, value: state.cards };
  },
};
