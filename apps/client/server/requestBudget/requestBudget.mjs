import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const storageKey = Symbol.for('bike4mind.requestBudget.v1');
const candidate = (globalThis[storageKey] ??= new AsyncLocalStorage());
const storage = candidate instanceof AsyncLocalStorage ? candidate : undefined;

export function getRemainingRequestTimeMs() {
  const scope = storage?.getStore();
  if (!scope?.active || scope.deadline === undefined) return undefined;
  return Math.max(0, scope.deadline - performance.now());
}

export async function withRequestBudget(context, callback) {
  const startedAt = performance.now();
  let remaining;
  try {
    remaining = context?.getRemainingTimeInMillis?.();
  } catch {
    remaining = undefined;
  }
  const proposedDeadline =
    typeof remaining === 'number' && Number.isFinite(remaining) && remaining > 0 ? startedAt + remaining : undefined;
  const deadline = Number.isFinite(proposedDeadline) ? proposedDeadline : undefined;
  if (!storage) return callback();
  const scope = { active: true, deadline };
  return storage.run(scope, async () => {
    try {
      return await callback();
    } finally {
      scope.active = false;
    }
  });
}
