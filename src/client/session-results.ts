import { applySettlement, readSettlement, type Settlement } from '../settlements';
import type { Card } from '../protocol';

type Entry = { event: { type: string; data: unknown } };
type EventSource = {
  getSnapshot(): {
    revision: number;
    entries: readonly Entry[];
    change: { kind: 'append' | 'prepend' | 'replace'; entries: readonly Entry[] } | { kind: 'settle-assistant' };
  };
  subscribe(listener: () => void): () => void;
};

const empty = new Map<string, Settlement[]>();
const noEvents = { subscribe: () => () => {}, getSnapshot: () => empty };
const stores = new WeakMap<EventSource, ReturnType<typeof createStore>>();

// Share one index across all visible turns of this DSH binding. Streaming
// assistant chunks must not rescan history or cause the cards to re-render.
function createStore(source: EventSource, sessionId: string) {
  let revision: number | undefined;
  let index = empty;
  return {
    subscribe: (listener: () => void) => source.subscribe(listener),
    getSnapshot() {
      const snapshot = source.getSnapshot();
      if (revision === snapshot.revision) return index;
      const incremental = revision !== undefined && snapshot.revision === revision + 1;
      revision = snapshot.revision;
      const change = snapshot.change;
      if (incremental && change.kind === 'settle-assistant') return index;
      const append = incremental && change.kind === 'append';
      const entries = append ? change.entries : snapshot.entries;
      let next = append ? index : empty;
      for (const { event } of entries) {
        const result = readSettlement(event, sessionId);
        if (!result) continue;
        if (next === index || next === empty) next = new Map(next);
        const { callId, data } = result;
        next.set(callId, [...(next.get(callId) ?? []), data]);
      }
      index = next;
      return index;
    },
  };
}

export function sessionResults(source?: EventSource, sessionId?: string) {
  if (!source || !sessionId) return noEvents;
  let store = stores.get(source);
  if (!store) {
    store = createStore(source, sessionId);
    stores.set(source, store);
  }
  return store;
}

export function restoreResult(card: Card, records?: Settlement[]) {
  if (!records) return card;
  const restored = { ...card };
  for (const record of records) applySettlement(restored, record);
  return restored;
}
