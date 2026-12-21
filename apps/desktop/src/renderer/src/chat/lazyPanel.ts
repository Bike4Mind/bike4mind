import { lazy, type ComponentType } from 'react';

const inFlight = new Set<Promise<unknown>>();

/** React.lazy for a named export, recording the load so tests can wait for the chunk. */
export function lazyPanel<P extends object>(load: () => Promise<ComponentType<P>>) {
  return lazy<ComponentType<P>>(() => {
    const loading = load().then(component => ({ default: component }));
    const done = () => inFlight.delete(loading);
    inFlight.add(loading);
    loading.then(done, done);
    return loading;
  });
}

export function panelLoadsPending(): boolean {
  return inFlight.size > 0;
}

/** Resolves once every panel load started so far has settled. */
export async function panelLoadsSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
