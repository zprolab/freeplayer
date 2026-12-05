// Minimal observable store: no dependency, no context, no hidden async. The
// app subscribes selectors to it; the controller dispatches events into it.

export type StoreListener<S> = (state: S, previous: S) => void;

export interface Store<S, E> {
  getState(): S;
  dispatch(event: E): void;
  subscribe(listener: StoreListener<S>): () => void;
}

export function createStore<S, E>(reducer: (state: S, event: E) => S, initialState: S): Store<S, E> {
  let state = initialState;
  const listeners = new Set<StoreListener<S>>();

  return {
    getState: () => state,
    dispatch(event: E): void {
      const previous = state;
      const next = reducer(previous, event);
      if (Object.is(next, previous)) return;
      state = next;
      for (const listener of [...listeners]) listener(next, previous);
    },
    subscribe(listener: StoreListener<S>): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
