/**
 * Tests for invokeMcpHandler circuit breaker integration: DB-backed check
 * blocking unhealthy integrations, in-memory breaker wrapping calls, and
 * CircuitBreakerError converted to a user-friendly message.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CircuitBreakerError } from '@bike4mind/utils';

// Hoisted mocks
const {
  mockIsMcpServerAvailable,
  mockLocalMcpHandler,
  mockGetBreaker,
  mockClassifyOperation,
  mockRecordCircuitBreakerRejection,
  mockFlushBreakerMetrics,
  mockIsIntegrationAuditName,
  mockAuditCreate,
} = vi.hoisted(() => ({
  mockIsMcpServerAvailable: vi.fn(),
  mockLocalMcpHandler: vi.fn(),
  mockGetBreaker: vi.fn(),
  mockClassifyOperation: vi.fn(),
  mockRecordCircuitBreakerRejection: vi.fn(),
  mockFlushBreakerMetrics: vi.fn(),
  mockIsIntegrationAuditName: vi.fn(),
  mockAuditCreate: vi.fn(),
}));

vi.mock('../services/integrationCircuitBreaker', () => ({
  isMcpServerAvailable: mockIsMcpServerAvailable,
}));

vi.mock('../services/mcpCircuitBreakers', () => ({
  getBreaker: mockGetBreaker,
  classifyOperation: mockClassifyOperation,
  flushBreakerMetrics: mockFlushBreakerMetrics,
  CircuitBreakerError,
}));

vi.mock('./mcpCall', () => ({
  handler: mockLocalMcpHandler,
}));

vi.mock('sst', () => ({
  Resource: {
    mcpHandler: { name: '' }, // Empty name forces local handler path
  },
}));

vi.mock('@bike4mind/database/models/infra/ops/RateLimitSnapshotModel', () => ({
  rateLimitSnapshotRepository: {
    getLatestByIntegration: vi.fn().mockResolvedValue(null),
    create: vi.fn(),
  },
}));

vi.mock('@bike4mind/database/models/infra/integrations/IntegrationAuditLogModel', () => ({
  isIntegrationAuditName: mockIsIntegrationAuditName,
  registerIntegrationAuditNames: () => ({ invalid: 0, added: [] }),
}));

vi.mock('./cloudwatch', () => ({
  recordRateLimitEvent: vi.fn(),
  recordCircuitBreakerRejection: mockRecordCircuitBreakerRejection,
}));

vi.mock('../integrations/integrationAuditLogger', () => ({
  IntegrationAuditLogger: {
    create: mockAuditCreate,
  },
}));

vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  normalizeEndpoint: vi.fn(),
  isNearLimit: vi.fn(),
}));

// Force local mode so we don't need Lambda mocks
vi.stubEnv('IS_LOCAL', 'true');

import { invokeMcpHandler } from './invokeMcpHandler';

// A github record whose server can start; one without a token is refused before any invoke.
const GITHUB_ENV = [{ key: 'GITHUB_ACCESS_TOKEN', value: 'test-token' }];

const USER_ID = 'user-1';

// Mock breaker whose execute() runs the given function
function createMockBreaker() {
  return {
    execute: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
}

// Mock breaker whose execute() rejects with CircuitBreakerError
function createOpenBreaker(name: string) {
  return {
    execute: vi.fn(async () => {
      throw new CircuitBreakerError(name, 'OPEN');
    }),
  };
}

describe('invokeMcpHandler circuit breaker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsMcpServerAvailable.mockResolvedValue({ available: true, reason: null });
    mockLocalMcpHandler.mockResolvedValue({ result: 'ok' });
    mockGetBreaker.mockReturnValue(createMockBreaker());
    mockClassifyOperation.mockReturnValue('read');
    mockRecordCircuitBreakerRejection.mockResolvedValue(undefined);
    mockFlushBreakerMetrics.mockResolvedValue(undefined);
    mockIsIntegrationAuditName.mockImplementation((value: unknown) =>
      ['github', 'atlassian', 'slack', 'linear', 'notion'].includes(value as string)
    );
    mockAuditCreate.mockReturnValue({ success: vi.fn(), failure: vi.fn() });
  });

  describe('integration audit gate', () => {
    const callTool = {
      name: 'github',
      envVariables: GITHUB_ENV,
      action: 'callTool',
      params: {},
    } as unknown as Parameters<typeof invokeMcpHandler>[0];

    it('audits a callTool whose server name the runtime registry accepts', async () => {
      await invokeMcpHandler(callTool);

      expect(mockIsIntegrationAuditName).toHaveBeenCalledWith('github');
      expect(mockAuditCreate).toHaveBeenCalledWith(expect.objectContaining({ integrationName: 'github' }));
    });

    it('does not audit a callTool whose server name the registry rejects', async () => {
      mockIsIntegrationAuditName.mockReturnValue(false);

      await invokeMcpHandler(callTool);

      expect(mockAuditCreate).not.toHaveBeenCalled();
    });
  });

  describe('DB-backed circuit breaker (Layer 1)', () => {
    it('should call the handler when integration is available', async () => {
      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        params: {},
      } as unknown as Parameters<typeof invokeMcpHandler>[0];

      const result = await invokeMcpHandler(payload);

      expect(mockIsMcpServerAvailable).toHaveBeenCalledWith('github');
      expect(mockLocalMcpHandler).toHaveBeenCalledWith(payload);
      expect(result).toEqual({ result: 'ok' });
    });

    it('should throw when integration is unavailable', async () => {
      mockIsMcpServerAvailable.mockResolvedValue({
        available: false,
        reason: 'github integration is currently unavailable (3 consecutive failures). Retry later.',
      });

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        params: {},
      } as unknown as Parameters<typeof invokeMcpHandler>[0];

      await expect(invokeMcpHandler(payload)).rejects.toThrow('github integration is currently unavailable');
      expect(mockLocalMcpHandler).not.toHaveBeenCalled();
    });

    it('should throw with default message when reason is null', async () => {
      mockIsMcpServerAvailable.mockResolvedValue({ available: false, reason: null });

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        params: {},
      } as unknown as Parameters<typeof invokeMcpHandler>[0];

      await expect(invokeMcpHandler(payload)).rejects.toThrow(
        'github integration is currently unavailable. Retry later.'
      );
      expect(mockLocalMcpHandler).not.toHaveBeenCalled();
    });

    it('should skip circuit breaker check when payload has no name', async () => {
      const payload = { action: 'listTools', params: {} } as unknown as Parameters<typeof invokeMcpHandler>[0];

      await invokeMcpHandler(payload);

      expect(mockIsMcpServerAvailable).not.toHaveBeenCalled();
      expect(mockLocalMcpHandler).toHaveBeenCalled();
    });
  });

  describe('In-memory circuit breaker (Layer 2)', () => {
    it('should wrap MCP calls with breaker.execute()', async () => {
      const mockBreaker = createMockBreaker();
      mockGetBreaker.mockReturnValue(mockBreaker);

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0];

      await invokeMcpHandler(payload);

      expect(mockClassifyOperation).toHaveBeenCalledWith('callTool', undefined);
      expect(mockGetBreaker).toHaveBeenCalledWith(USER_ID, 'github', 'read');
      expect(mockBreaker.execute).toHaveBeenCalledOnce();
    });

    it('should run a call with no user outside any shared breaker', async () => {
      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        params: {},
      } as unknown as Parameters<typeof invokeMcpHandler>[0];

      await expect(invokeMcpHandler(payload)).resolves.toEqual({ result: 'ok' });

      expect(mockGetBreaker).not.toHaveBeenCalled();
      expect(mockLocalMcpHandler).toHaveBeenCalledOnce();
    });

    it('should pass "write" op type for write operations', async () => {
      mockClassifyOperation.mockReturnValue('write');
      const mockBreaker = createMockBreaker();
      mockGetBreaker.mockReturnValue(mockBreaker);

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        toolName: 'create_issue',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0];

      await invokeMcpHandler(payload);

      expect(mockClassifyOperation).toHaveBeenCalledWith('callTool', 'create_issue');
      expect(mockGetBreaker).toHaveBeenCalledWith(USER_ID, 'github', 'write');
    });

    it('should pass "read" op type for read operations', async () => {
      mockClassifyOperation.mockReturnValue('read');
      const mockBreaker = createMockBreaker();
      mockGetBreaker.mockReturnValue(mockBreaker);

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        toolName: 'get_issue',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0];

      await invokeMcpHandler(payload);

      expect(mockClassifyOperation).toHaveBeenCalledWith('callTool', 'get_issue');
      expect(mockGetBreaker).toHaveBeenCalledWith(USER_ID, 'github', 'read');
    });

    it('should convert CircuitBreakerError to user-friendly message', async () => {
      mockGetBreaker.mockReturnValue(createOpenBreaker('github'));

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0];

      await expect(invokeMcpHandler(payload)).rejects.toThrow(
        'github integration is temporarily unavailable due to repeated failures'
      );
    });

    it('should emit CloudWatch rejection metric when circuit breaker rejects', async () => {
      mockGetBreaker.mockReturnValue(createOpenBreaker('github'));

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0];

      await expect(invokeMcpHandler(payload)).rejects.toThrow();

      expect(mockRecordCircuitBreakerRejection).toHaveBeenCalledWith('github');
    });

    // The throw ends the invocation, so the rejection metric must land before it.
    it('does not throw the rejection until the rejection metric has settled', async () => {
      mockGetBreaker.mockReturnValue(createOpenBreaker('github'));
      let releaseMetric: () => void = () => {};
      mockRecordCircuitBreakerRejection.mockReturnValueOnce(
        new Promise<void>(resolve => {
          releaseMetric = resolve;
        })
      );
      let settled = false;

      const call = invokeMcpHandler({
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0]).catch((error: unknown) => {
        settled = true;
        throw error;
      });
      const outcome = expect(call).rejects.toThrow('temporarily unavailable');

      await vi.waitFor(() => expect(mockRecordCircuitBreakerRejection).toHaveBeenCalledWith('github'));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);

      releaseMetric();
      await outcome;
    });

    // Transition metrics are started inside the breaker; the invocation must drain them before it returns.
    it('does not settle until pending breaker transition metrics are flushed', async () => {
      let releaseFlush: () => void = () => {};
      mockFlushBreakerMetrics.mockReturnValueOnce(
        new Promise<void>(resolve => {
          releaseFlush = resolve;
        })
      );
      let settled = false;

      const call = invokeMcpHandler({
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0]).then(result => {
        settled = true;
        return result;
      });

      await vi.waitFor(() => expect(mockFlushBreakerMetrics).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);

      releaseFlush();
      await expect(call).resolves.toEqual({ result: 'ok' });
    });

    it('should propagate non-CircuitBreakerError errors unchanged', async () => {
      const mockBreaker = {
        execute: vi.fn(async () => {
          throw new Error('MCP handler invocation failed: 502');
        }),
      };
      mockGetBreaker.mockReturnValue(mockBreaker);

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0];

      await expect(invokeMcpHandler(payload)).rejects.toThrow('MCP handler invocation failed: 502');
    });

    it('should sequence: DB check first, then in-memory breaker', async () => {
      // DB check blocks first
      mockIsMcpServerAvailable.mockResolvedValue({
        available: false,
        reason: 'github blocked by admin',
      });
      const mockBreaker = createMockBreaker();
      mockGetBreaker.mockReturnValue(mockBreaker);

      const payload = {
        name: 'github',
        envVariables: GITHUB_ENV,
        action: 'callTool',
        userId: USER_ID,
        params: {},
      } as Parameters<typeof invokeMcpHandler>[0];

      await expect(invokeMcpHandler(payload)).rejects.toThrow('github blocked by admin');

      // In-memory breaker should never have been called
      expect(mockBreaker.execute).not.toHaveBeenCalled();
    });
  });
});
