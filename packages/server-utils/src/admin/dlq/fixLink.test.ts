import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ failures: vi.fn(), attach: vi.fn(), logs: vi.fn(), verify: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  dlqFailureRepository: { findForMessages: h.failures },
  dlqFixLinkRepository: { attach: h.attach },
}));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({
  getDlqByLabel: (label: string) => (label === 'fixture' ? { sourceQueue: 'source' } : undefined),
  getSourceQueueUrl: () => 'https://sqs.example.test/000000000000/app-dev-source',
}));
vi.mock('@bike4mind/server-utils/utils/dlqConsumerLogs', () => ({
  resolveConsumerLogs: h.logs,
  settleWithinBudget: (values: Promise<unknown>[]) => Promise.all(values),
}));
vi.mock('./fixVerification', async importOriginal => ({
  ...(await importOriginal<typeof import('./fixVerification')>()),
  verifyFixLink: h.verify,
}));

import { attachDlqFix } from './fixLink';
import { recordedFailureSignature } from './failureSignature';

const bug = { queueLabel: 'app-dev-source', errorType: 'Error', errorMessage: 'boom', category: 'bug' };
const input = { queueLabel: 'fixture', messageId: 'm1', prUrl: 'https://github.com/o/r/pull/7', attachedBy: 'u1' };

describe('attachDlqFix', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.failures.mockResolvedValue([bug]);
    h.logs.mockResolvedValue({ consumerCommit: 'b'.repeat(40) });
    h.verify.mockResolvedValue('verified');
  });
  it('links the PR to the failure signature and verifies it against the running commit', async () => {
    expect(await attachDlqFix(input)).toEqual({
      signature: recordedFailureSignature(bug as never),
      repository: 'o/r',
      pullNumber: 7,
      fixVerification: 'verified',
    });
    expect(h.failures).toHaveBeenCalledWith('app-dev-source', ['m1']);
    expect(h.attach).toHaveBeenCalledWith(
      expect.objectContaining({ queueLabel: 'app-dev-source', repository: 'o/r', pullNumber: 7, attachedBy: 'u1' })
    );
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ pullNumber: 7 }), 'b'.repeat(40));
  });
  it.each([
    ['a non-GitHub URL', { prUrl: 'https://example.test/pull/7' }, [bug]],
    ['an unregistered queue', { queueLabel: 'other' }, [bug]],
    ['a message with no recorded failure', {}, []],
    ['a failure that is not a bug', {}, [{ ...bug, category: 'timeout' }]],
  ])('rejects %s without writing', async (_name, override, failures) => {
    h.failures.mockResolvedValue(failures);
    await expect(attachDlqFix({ ...input, ...override })).rejects.toThrow();
    expect(h.attach).not.toHaveBeenCalled();
  });
});
