import type { IPlatformAttempt, IPlatformAttemptRegistration, IPlatformUsageEventInput } from '@bike4mind/common';

const attempts = new Map<string, IPlatformAttempt>();
const events = new Map<string, IPlatformUsageEventInput>();
const receipts = new Map<string, { result: Record<string, unknown>; expiresAt: number }>();
const requireAttempt = (id: string) => {
  const attempt = attempts.get(id);
  if (!attempt) throw new Error('Missing test platform attempt');
  return attempt;
};

export const highlightsTestStorage = {
  usageEvents: () => [...events.values()],
  reset() {
    attempts.clear();
    events.clear();
    receipts.clear();
  },
  cacheRepository: {
    async claimDedup(key: string, result: Record<string, unknown>, ttl: number) {
      const existing = receipts.get(key);
      if (existing && existing.expiresAt > Date.now())
        return { claimed: false, existingData: structuredClone(existing.result) };
      receipts.set(key, { result: structuredClone(result), expiresAt: Date.now() + ttl });
      return { claimed: true };
    },
    async readDedup(key: string) {
      const existing = receipts.get(key);
      return existing && existing.expiresAt > Date.now() ? structuredClone(existing.result) : null;
    },
    async casUpdateDedup(key: string, field: string, value: string, result: Record<string, unknown>, ttl?: number) {
      const existing = receipts.get(key);
      if (!existing || existing.result[field] !== value) return false;
      receipts.set(key, {
        result: structuredClone(result),
        expiresAt: ttl === undefined ? existing.expiresAt : Date.now() + ttl,
      });
      return true;
    },
  },
  platformAttemptRepository: {
    async get(id: string) {
      return structuredClone(attempts.get(id) ?? null);
    },
    async register(input: IPlatformAttemptRegistration) {
      if (!attempts.has(input.providerCallId))
        attempts.set(input.providerCallId, {
          ...input,
          state: 'registered',
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      return structuredClone(requireAttempt(input.providerCallId));
    },
    async claimDispatch(id: string, dispatchedAt: Date) {
      const attempt = requireAttempt(id);
      if (attempt.state !== 'registered') return false;
      attempt.state = 'dispatched';
      attempt.dispatchedAt = dispatchedAt;
      return true;
    },
    async stageUsage(id: string, fact: IPlatformUsageEventInput) {
      const attempt = requireAttempt(id);
      attempt.usage = structuredClone(fact);
      attempt.state = 'usage_known';
      return structuredClone(attempt);
    },
    async markRecorded(id: string) {
      requireAttempt(id).state = 'recorded';
    },
    async markUnresolved(id: string) {
      requireAttempt(id).state = 'unresolved';
    },
    async recoverable({ now, executionId }: { now: Date; executionId?: string }) {
      return {
        attempts: [...attempts.values()]
          .filter(
            a =>
              (!executionId || a.attribution.executionId === executionId) &&
              (a.state === 'usage_known' || (['registered', 'dispatched'].includes(a.state) && a.leaseExpiresAt <= now))
          )
          .map(a => structuredClone(a)),
      };
    },
    async diagnostics({ executionId }: { executionId?: string }) {
      const pending = [...attempts.values()].filter(
        a => a.state !== 'recorded' && (!executionId || a.attribution.executionId === executionId)
      );
      return {
        attempts: structuredClone(pending),
        total: pending.length,
        byState: {
          registered: 0,
          dispatched: 0,
          usage_known: 0,
          unresolved: 0,
          ...Object.fromEntries(
            ['registered', 'dispatched', 'usage_known', 'unresolved'].map(state => [
              state,
              pending.filter(a => a.state === state).length,
            ])
          ),
        },
      };
    },
  },
  usageEventRepository: {
    async findPlatformCall(id: string) {
      return events.get(id) ?? null;
    },
    async recordPlatform(fact: IPlatformUsageEventInput) {
      events.set(fact.providerCallId, structuredClone(fact));
      return { ...fact, id: fact.providerCallId, createdAt: new Date(), updatedAt: new Date() };
    },
  },
};
