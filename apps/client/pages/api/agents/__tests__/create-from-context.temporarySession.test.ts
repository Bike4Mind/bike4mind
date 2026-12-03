import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));

vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitRequestCompletion: vi.fn().mockResolvedValue({ release: async () => {} }),
}));

/** A temporary chat must not be turned into an agent: the agent and its project outlive the cleanup. */
const h = vi.hoisted(() => ({
  handler: null as null | ((req: unknown, res: unknown) => Promise<unknown>),
  findById: vi.fn(),
  countByUserId: vi.fn(),
  agentCreate: vi.fn(),
  projectCreate: vi.fn(),
  findAllBySessionId: vi.fn(),
}));

vi.mock('@client/server/middlewares/baseApi', () => ({
  baseApi: () => ({
    post: (fn: (req: unknown, res: unknown) => Promise<unknown>) => {
      h.handler = fn;
      return {};
    },
  }),
}));

vi.mock('@bike4mind/database', () => ({
  sessionRepository: { findById: h.findById },
  questRepository: { findAllBySessionId: h.findAllBySessionId },
  agentOpsSettingsRepository: { getSettings: vi.fn().mockResolvedValue(null) },
  fabFileRepository: {},
  agentRepository: { countByUserId: h.countByUserId, create: h.agentCreate },
  projectRepository: { create: h.projectCreate },
  apiKeyRepository: {},
  adminSettingsRepository: {},
  creditTransactionRepository: {},
  userRepository: {},
  withTransaction: vi.fn(),
}));
vi.mock('@bike4mind/database/models/ai/AgentModel', () => ({
  agentRepository: { countByUserId: h.countByUserId, create: h.agentCreate },
}));

vi.mock('@bike4mind/server-utils/dataLakes/attachmentLakeAccess', () => ({ createAttachmentLakeAccess: vi.fn() }));
vi.mock('@bike4mind/llm-adapters', () => ({ getAvailableModels: vi.fn(), getLlmByModel: vi.fn() }));
vi.mock('@bike4mind/services', () => ({ apiKeyService: {}, creditService: {}, meterCompletionBackend: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: vi.fn() }));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({ createRequestCompletionMeter: vi.fn() }));

await import('../create-from-context');

function fire() {
  const req = {
    body: { agentName: 'Helper', sessionId: '67dbe18a7f9cf1fa5d9686aa' },
    user: { id: 'user-1', level: 'ProUser' },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  return h.handler!(req, res);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.countByUserId.mockResolvedValue(0);
  h.findAllBySessionId.mockRejectedValue(new Error('stop after admission'));
});

describe('POST /api/agents/create-from-context - temporary sessions', () => {
  it('403s a temporary session before reading its messages or writing anything', async () => {
    h.findById.mockResolvedValue({ id: 'sess-1', userId: 'user-1', retentionMode: 'temporary' });

    const error = await fire().catch(e => e);

    expect(error).toMatchObject({
      statusCode: 403,
      additionalInfo: { reason: 'temporary_session', action: 'export' },
    });
    expect(h.findAllBySessionId).not.toHaveBeenCalled();
    expect(h.projectCreate).not.toHaveBeenCalled();
    expect(h.agentCreate).not.toHaveBeenCalled();
  });

  it('lets a standard session through to generation', async () => {
    h.findById.mockResolvedValue({ id: 'sess-1', userId: 'user-1' });

    await fire().catch(() => undefined);

    expect(h.findAllBySessionId).toHaveBeenCalled();
  });
});
