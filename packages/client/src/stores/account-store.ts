import { create } from 'zustand';
import { useAuthStore } from './auth.js';

type Write<S> = (patch: Partial<S> | ((state: S) => Partial<S>)) => void;

// Each login gets fresh actions. A continuation from a previous login keeps
// its old writer, including inside catch/finally or an optimistic rollback.
export function createAccountStore<S extends object>(
  initialize: (set: Write<S>, get: () => S, current: () => boolean) => S,
) {
  let generation = 0;
  function state(set: Write<S>, get: () => S) {
    const started = generation;
    const current = () => started === generation;
    return initialize(
      (patch) => {
        if (current()) set(patch);
      },
      () => {
        if (!current()) throw new Error('Session changed');
        return get();
      },
      current,
    );
  }
  const store = create<S>((set, get) => state(set, get));
  useAuthStore.subscribe((next, previous) => {
    if (next.user?.id === previous.user?.id) return;
    generation++;
    store.setState(state(store.setState, store.getState), true);
  });
  return store;
}
