import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  countByUserId: vi.fn(),
  agentCreate: vi.fn(),
}));

vi.mock('@server/utils/callerModelList', () => ({
  getCallerModelList: async () => ({ models: [{ id: 'catalog-model', type: 'text' }], supersededModels: [] }),
}));

vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: h.findById } }));
vi.mock('@bike4mind/database/models/ai/AgentModel', () => ({
  agentRepository: { countByUserId: h.countByUserId, create: h.agentCreate },
}));
vi.mock('@bike4mind/db-core', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));

import { AGENT_LIMIT_REACHED_ERROR_CODE, type IUserDocument } from '@bike4mind/common';
import { createAgent } from './createAgent';
import { AgentValidationError } from '@server/utils/agentValidation';

const USER = { id: 'user-1' } as IUserDocument;

describe('createAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findById.mockResolvedValue({ id: 'user-1', level: 'DemoUser', currentCredits: 0 });
    h.agentCreate.mockImplementation(async (data: Record<string, unknown>) => ({ id: 'agent-1', ...data }));
  });

  it('tags the per-tier cap rejection with agent_limit_reached and creates nothing', async () => {
    h.countByUserId.mockResolvedValue(2);

    const error = await createAgent({ name: 'Agent' }, USER).catch(e => e);

    expect(error).toMatchObject({
      name: 'BadRequestError',
      statusCode: 400,
      message: 'Agent limit reached for your tier (2 max)',
      additionalInfo: { errorCode: AGENT_LIMIT_REACHED_ERROR_CODE },
    });
    expect(h.agentCreate).not.toHaveBeenCalled();
  });

  it('leaves other rejections untagged', async () => {
    const error = await createAgent({ name: 'Agent', preferredModel: 'not-a-model' }, USER).catch(e => e);

    expect(error).toMatchObject({ name: 'BadRequestError', message: 'Invalid model: not-a-model' });
    expect(error.additionalInfo).toBeUndefined();
  });

  it('creates the agent for the caller under the cap', async () => {
    h.countByUserId.mockResolvedValue(1);

    const { agent, userCredits } = await createAgent({ name: 'Agent' }, USER);

    expect(agent).toMatchObject({ id: 'agent-1', name: 'Agent', userId: 'user-1', useOwnCredits: false });
    expect(userCredits).toBe(0);
  });

  it('refuses an allocation above the balance without debiting or creating', async () => {
    h.countByUserId.mockResolvedValue(0);

    const error = await createAgent({ name: 'Agent', useOwnCredits: true, currentCredits: 5 }, USER).catch(e => e);

    expect(error).toMatchObject({ name: 'BadRequestError', message: expect.stringContaining('Insufficient credits') });
    expect(h.agentCreate).not.toHaveBeenCalled();
  });

  it('refuses when the user does not exist', async () => {
    h.findById.mockResolvedValue(null);

    const error = await createAgent({ name: 'Agent' }, USER).catch(e => e);

    expect(error).toMatchObject({ statusCode: 400, message: 'User not found' });
    expect(error).not.toBeInstanceOf(AgentValidationError);
    expect(h.agentCreate).not.toHaveBeenCalled();
  });
});
