// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ claim: vi.fn(), dispatch: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  callableFunctionCallRepository: { rewrite: vi.fn() },
  callableFunctionResultRepository: { claim: h.claim, finish: vi.fn(async () => 'ok') },
}));
vi.mock('./dispatch', () => ({ dispatchFunctionCall: h.dispatch }));
vi.mock('./timeLimit', () => ({ resolveCallableFunctionTimeLimitMs: async () => 1000 }));

import { runQueuedFunctionCall } from './asyncCalls';

beforeEach(() => {
  vi.clearAllMocks();
  h.dispatch.mockResolvedValue({ outcome: 'ok' });
});

describe('runQueuedFunctionCall usage', () => {
  it.each([
    [{ client: 'cli' }, { client: 'cli', impersonated: undefined }],
    [{ impersonated: true }, { client: undefined, impersonated: true }],
    [{}, { client: undefined, impersonated: undefined }],
  ])('hands the dispatcher what was stored with the call: %o', async (stored, usage) => {
    h.claim.mockResolvedValue({ callerUserId: 'u1', functionId: 'fn-1', input: {}, ...stored });
    await runQueuedFunctionCall({ callId: 'call-1' });
    expect(h.dispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ usage }));
  });
});
