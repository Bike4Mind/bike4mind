import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database', () => ({ platformAttemptRepository: {}, usageEventRepository: {} }));

import { PlatformCompletionAccountingError } from '@bike4mind/services';
import { createSecopsTriageAccounting, recoverSecopsTriageAccounting } from './secopsTriageAccounting';

const record = { messageId: 'message-one', eventSourceARN: 'queue:test-one' };
const makeContext = () => createSecopsTriageAccounting(record, Date.now() + 90_000, 'test');

beforeEach(() => vi.restoreAllMocks());

describe('SecOps queue accounting context', () => {
  it('hashes trusted queue identity, separates executions and uses the runtime environment', () => {
    const first = makeContext();
    const again = makeContext();
    const otherQueue = createSecopsTriageAccounting(
      { ...record, eventSourceARN: 'queue:test-two' },
      Date.now() + 90_000,
      'production'
    );
    expect(first.attribution).toEqual(again.attribution);
    expect(first.attribution).toMatchObject({ operation: 'secops_triage', environment: 'test' });
    expect(first.attribution.executionId).toMatch(/^secops-execution-[a-f0-9]{64}$/);
    expect(JSON.stringify(first.attribution)).not.toContain('message-one');
    expect(otherQueue.attribution.executionId).not.toBe(first.attribution.executionId);
    expect(otherQueue.attribution.environment).toBe('production');
  });

  it.each([
    [{ ...record, messageId: '' }, 90_000, 'test'],
    [{ ...record, eventSourceARN: '' }, 90_000, 'test'],
    [record, NaN, 'test'],
    [record, 90_000, ''],
  ])('rejects missing trusted execution context before registration', (identity, deadline, stage) => {
    expect(() => createSecopsTriageAccounting(identity, deadline, stage)).toThrow(PlatformCompletionAccountingError);
  });
});

describe('SecOps accounting recovery', () => {
  const page = (over: Record<string, unknown> = {}) => ({
    attempts: [],
    total: 0,
    byState: { registered: 0, dispatched: 0, usage_known: 0, unresolved: 0 },
    ...over,
  });
  function harness() {
    const context = makeContext();
    const diagnostics = vi.spyOn(context.accounting, 'diagnostics').mockResolvedValue(page());
    const settle = vi.spyOn(context.accounting, 'settle').mockResolvedValue(undefined);
    const recover = vi.spyOn(context.accounting, 'recover');
    return { context, diagnostics, settle, recover };
  }

  it('settles known usage across pages and leaves no-send registrations unchanged', async () => {
    const { context, diagnostics, settle, recover } = harness();
    const usage = { providerCallId: 'known' };
    diagnostics.mockResolvedValueOnce(
      page({
        attempts: [{ providerCallId: 'known', state: 'usage_known', usage }],
        total: 2,
        byState: { registered: 1, dispatched: 0, usage_known: 1, unresolved: 0 },
        nextCursor: 'known',
      }) as never
    );
    diagnostics.mockResolvedValue(
      page({ total: 1, byState: { registered: 1, dispatched: 0, usage_known: 0, unresolved: 0 } })
    );
    await recoverSecopsTriageAccounting(context);
    expect(settle).toHaveBeenCalledWith('known', usage);
    expect(diagnostics).toHaveBeenNthCalledWith(2, expect.objectContaining({ afterProviderCallId: 'known' }));
    expect(recover).not.toHaveBeenCalled();
  });

  it.each(['dispatched', 'unresolved'])('settles known usage but keeps mixed %s accounting fenced', async state => {
    const { context, diagnostics, settle } = harness();
    const usage = { providerCallId: 'known' };
    diagnostics.mockResolvedValueOnce(
      page({
        attempts: [{ providerCallId: 'known', state: 'usage_known', usage }],
        total: 2,
        byState: { registered: 0, dispatched: 0, usage_known: 1, unresolved: 0, [state]: 1 },
      }) as never
    );
    diagnostics.mockResolvedValue(
      page({ total: 1, byState: { registered: 0, dispatched: 0, usage_known: 0, unresolved: 0, [state]: 1 } })
    );
    await expect(recoverSecopsTriageAccounting(context)).rejects.toMatchObject({ reason: 'recovery_pending' });
    expect(settle).toHaveBeenCalledWith('known', usage);
  });

  it('permits expired registered-only receipts without marking them unresolved', async () => {
    const { context, diagnostics, settle, recover } = harness();
    diagnostics.mockResolvedValue(
      page({ total: 1, byState: { registered: 1, dispatched: 0, usage_known: 0, unresolved: 0 } })
    );
    await recoverSecopsTriageAccounting(context);
    expect(settle).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });

  it.each(['dispatched', 'unresolved'])('fences %s accounting on an incomplete execution', async state => {
    const { context, diagnostics } = harness();
    diagnostics.mockResolvedValue(
      page({ total: 1, byState: { registered: 0, dispatched: 0, usage_known: 0, unresolved: 0, [state]: 1 } })
    );
    await expect(recoverSecopsTriageAccounting(context)).rejects.toMatchObject({ reason: 'recovery_pending' });
  });

  it('allows durable unresolved receipts only for completed business work', async () => {
    const { context, diagnostics } = harness();
    diagnostics.mockResolvedValue(
      page({ total: 2, byState: { registered: 1, dispatched: 0, usage_known: 0, unresolved: 1 } })
    );
    await expect(recoverSecopsTriageAccounting(context)).rejects.toMatchObject({ reason: 'recovery_pending' });
    await expect(recoverSecopsTriageAccounting(context, true)).resolves.toBeUndefined();
  });

  it.each(['dispatched', 'usage_known'])(
    'does not acknowledge incomplete %s receipts even after business completion',
    async state => {
      const { context, diagnostics } = harness();
      diagnostics.mockResolvedValue(
        page({ total: 1, byState: { registered: 0, dispatched: 0, usage_known: 0, unresolved: 0, [state]: 1 } })
      );
      await expect(recoverSecopsTriageAccounting(context, true)).rejects.toMatchObject({ reason: 'recovery_pending' });
    }
  );

  it.each(['inspection', 'settlement'])('fails closed on %s errors without exposing datastore details', async phase => {
    const { context, diagnostics, settle } = harness();
    if (phase === 'inspection') diagnostics.mockRejectedValueOnce(new Error('private transport detail'));
    else {
      diagnostics.mockResolvedValueOnce(
        page({ attempts: [{ providerCallId: 'known', state: 'usage_known', usage: {} }] }) as never
      );
      settle.mockRejectedValueOnce(new Error('private transport detail'));
    }
    await expect(recoverSecopsTriageAccounting(context)).rejects.toMatchObject({ reason: 'recovery_failed' });
  });

  it('bounds recovery by the reserve and rejects nonadvancing cursors', async () => {
    const { context, diagnostics } = harness();
    context.deadlineAt = Date.now() + 100;
    await expect(recoverSecopsTriageAccounting(context)).rejects.toMatchObject({ reason: 'recovery_deadline' });
    context.deadlineAt = Date.now() + 90_000;
    diagnostics.mockResolvedValue(page({ nextCursor: 'same' }));
    await expect(recoverSecopsTriageAccounting(context)).rejects.toMatchObject({ reason: 'recovery_cursor' });
  });
});
