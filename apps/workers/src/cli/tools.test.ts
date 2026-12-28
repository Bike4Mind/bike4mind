import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

// Keep @bike4mind/common real so resolveRequestId / sanitizeRequestId and the
// header constants run for real - this is an integration test of the handler's
// request-ID plumbing and header/body parity, not a unit test.

vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://test/%STAGE%', STAGE: 'test' },
}));

vi.mock('@bike4mind/observability', () => {
  class Logger {
    updateMetadata = vi.fn(() => this);
    info = vi.fn();
    error = vi.fn();
    debug = vi.fn();
    warn = vi.fn();
  }
  return { Logger };
});

vi.mock('@bike4mind/utils', () => ({
  registerLambdaErrorHandlers: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  // readyState 1 === connected, so the handler skips connectDB entirely
  mongoose: { connection: { readyState: 1 } },
  adminSettingsRepository: {},
  apiKeyRepository: {},
  toolExecutionLogRepository: {},
}));

vi.mock('@bike4mind/services', () => ({ cliTools: { executeServerTool: vi.fn() } }));

vi.mock('@bike4mind/server-utils/decisions/runDecision', () => ({ runDecision: vi.fn() }));
// The billed web tools pull the credit-hold stack in; this suite only checks they are handed over.
vi.mock('@bike4mind/server-utils/cli/webToolExecutors', () => ({
  buildWebToolExecutors: vi.fn(() => ({ web_search: vi.fn(), web_fetch: vi.fn() })),
}));
vi.mock('@bike4mind/server-utils/integrations/slack/assistant/slackToolExecutors', () => ({
  buildSlackToolExecutors: vi.fn(() => ({ search_messages: vi.fn() })),
}));
// decisionErrors pulls the input resolver and the data-lake access chain in at import time; this
// handler test only needs the executor to exist.
vi.mock('@bike4mind/server-utils/decisions/decisionErrors', () => ({ describeDecisionFailure: vi.fn() }));

vi.mock('@bike4mind/server-utils/cli/auth', () => ({
  // verifyApiKey is imported by resolveContractAuth; unused on the jwtOnly tools
  // path but must exist so the mocked module doesn't throw on the missing export.
  verifyApiKey: vi.fn(),
  verifyJwtToken: vi.fn(),
  checkRateLimit: vi.fn(),
}));

// Keep the real validateToolRequest (pure), stub only executeToolWithLogging
// so we can drive the result/handled-failure branches deterministically.
vi.mock('@bike4mind/server-utils/cli/toolsHandler.shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/cli/toolsHandler.shared')>();
  return { ...actual, executeToolWithLogging: vi.fn() };
});

import { handleToolRequest } from './tools';
import { executeToolWithLogging, SUPPORTED_TOOLS } from '@bike4mind/server-utils/cli/toolsHandler.shared';
import { verifyJwtToken, checkRateLimit } from '@bike4mind/server-utils/cli/auth';
import { REQUEST_ID_HEADER, ToolExecutionRequestSchema } from '@bike4mind/common';

const VALID_BODY = JSON.stringify({ toolName: 'weather_info', input: { city: 'Tokyo' } });

function makeEvent(opts: { body?: string; headers?: Record<string, string> }): APIGatewayProxyEventV2 {
  // any: minimal stand-in - only the fields the handler actually reads
  return {
    headers: { authorization: 'Bearer token', ...(opts.headers ?? {}) },
    body: opts.body,
    rawPath: '/api/ai/v1/tools',
    requestContext: { http: { method: 'POST' } },
  } as any;
}

function parse(result: APIGatewayProxyStructuredResultV2) {
  return {
    status: result.statusCode,
    header: result.headers?.[REQUEST_ID_HEADER],
    body: JSON.parse(result.body as string),
  };
}

describe('tools Lambda handler — request ID correlation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyJwtToken).mockResolvedValue({ id: 'user-1', email: 'u@example.com' } as any);
    vi.mocked(checkRateLimit).mockResolvedValue(undefined);
  });

  it('echoes a caller X-Request-ID in both header and body on the success result path', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({ success: true, data: { temp: 21 } } as any);

    const { status, header, body } = parse(
      (await handleToolRequest(makeEvent({ body: VALID_BODY, headers: { 'x-request-id': 'caller-1' } }))) as any
    );

    expect(status).toBe(200);
    expect(header).toBe('caller-1');
    expect(body.request_id).toBe('caller-1');
    // result fields are preserved alongside the echoed id
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ temp: 21 });
  });

  it('counts against its own rate-limit bucket, not the budget shared with agent/CLI traffic', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({ success: true, data: {} } as any);

    await handleToolRequest(makeEvent({ body: VALID_BODY }));

    expect(checkRateLimit).toHaveBeenCalledWith(expect.any(String), undefined, { bucket: 'tools' });
  });

  it('includes request_id on the handled-failure result path (500)', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({
      success: false,
      error: 'tool blew up',
    } as any);

    const { status, header, body } = parse(
      (await handleToolRequest(makeEvent({ body: VALID_BODY, headers: { 'x-request-id': 'caller-2' } }))) as any
    );

    expect(status).toBe(500);
    expect(header).toBe('caller-2');
    expect(body.request_id).toBe('caller-2');
    expect(body.success).toBe(false);
  });

  it('accepts the legacy Request-ID header on the result path', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({ success: true } as any);

    const { header, body } = parse(
      (await handleToolRequest(makeEvent({ body: VALID_BODY, headers: { 'request-id': 'legacy-1' } }))) as any
    );

    expect(header).toBe('legacy-1');
    expect(body.request_id).toBe('legacy-1');
  });

  it('generates a request ID when the caller provides none, and header matches body', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({ success: true } as any);

    const { header, body } = parse((await handleToolRequest(makeEvent({ body: VALID_BODY }))) as any);

    expect(header).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.request_id).toBe(header);
  });

  it('echoes the request ID on the invalid-body error path', async () => {
    const { status, header, body } = parse(
      (await handleToolRequest(makeEvent({ body: '{invalid', headers: { 'x-request-id': 'caller-3' } }))) as any
    );

    expect(status).toBe(400);
    expect(header).toBe('caller-3');
    expect(body.request_id).toBe('caller-3');
    expect(executeToolWithLogging).not.toHaveBeenCalled();
  });

  it('echoes the request ID on the auth-failure error path (401)', async () => {
    vi.mocked(verifyJwtToken).mockRejectedValue(new Error('bad token'));

    const { status, header, body } = parse(
      (await handleToolRequest(makeEvent({ body: VALID_BODY, headers: { 'x-request-id': 'caller-4' } }))) as any
    );

    expect(status).toBe(401);
    expect(header).toBe('caller-4');
    expect(body.request_id).toBe('caller-4');
  });

  it('prefers a pre-resolved request ID passed by the wrapper over the event headers', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({ success: true } as any);

    const { header, body } = parse(
      (await handleToolRequest(makeEvent({ body: VALID_BODY, headers: { 'x-request-id': 'from-header' } }), {
        requestId: 'from-wrapper',
      })) as any
    );

    expect(header).toBe('from-wrapper');
    expect(body.request_id).toBe('from-wrapper');
  });
});

describe('decide on the CLI tools endpoint', () => {
  beforeEach(() => {
    vi.mocked(verifyJwtToken).mockResolvedValue({ id: 'user-1', email: 'u@example.com' } as any);
    vi.mocked(checkRateLimit).mockResolvedValue(undefined);
  });

  it('accepts a decide body and hands the handler an executor for it', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({ success: true, content: '{}' } as any);
    const body = JSON.stringify({
      toolName: 'decide',
      input: { input: 'Payouts failing', questions: [{ type: 'predicate', name: 'is_urgent', instructions: 'x' }] },
    });

    const { status } = parse((await handleToolRequest(makeEvent({ body }))) as any);

    expect(status).toBe(200);
    const [, context] = vi.mocked(executeToolWithLogging).mock.calls[0];
    expect(typeof context.executors?.decide).toBe('function');
    expect(context.userId).toBe('user-1');
  });
});

describe('Slack read tools on the CLI tools endpoint', () => {
  it('hands the Slack executors to the shared handler', async () => {
    vi.mocked(verifyJwtToken).mockResolvedValue({ id: 'user-1', email: 'u@example.com' } as never);
    vi.mocked(checkRateLimit).mockResolvedValue(undefined);
    vi.mocked(executeToolWithLogging)
      .mockReset()
      .mockResolvedValue({ success: true, content: '{}' } as never);

    const body = JSON.stringify({ toolName: 'search_messages', input: { query: 'x' } });
    const { status } = parse((await handleToolRequest(makeEvent({ body }))) as never);

    expect(status).toBe(200);
    const [, context] = vi.mocked(executeToolWithLogging).mock.calls[0];
    expect(typeof context.executors?.search_messages).toBe('function');
    expect(context.userId).toBe('user-1');
  });
});

describe('billed web tools on the CLI tools endpoint', () => {
  beforeEach(() => {
    vi.mocked(verifyJwtToken).mockResolvedValue({ id: 'user-1', email: 'u@example.com' } as any);
    vi.mocked(checkRateLimit).mockResolvedValue(undefined);
  });

  it.each(['web_search', 'web_fetch'])('hands the handler a billed executor for %s', async toolName => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({ success: true, content: 'ok' } as any);
    const body = JSON.stringify({ toolName, input: { query: 'q', url: 'https://example.com' } });

    const { status } = parse((await handleToolRequest(makeEvent({ body }))) as any);

    expect(status).toBe(200);
    const [, context] = vi.mocked(executeToolWithLogging).mock.calls[0];
    expect(typeof context.executors?.[toolName as 'web_search' | 'web_fetch']).toBe('function');
  });

  it('answers 422 with the insufficient_credits code when the caller cannot afford the call', async () => {
    vi.mocked(executeToolWithLogging).mockResolvedValue({
      success: false,
      error: 'You do not have enough credits for web search.',
      errorCode: 'insufficient_credits',
    } as any);
    const body = JSON.stringify({ toolName: 'web_search', input: { query: 'q' } });

    const { status, body: responseBody } = parse((await handleToolRequest(makeEvent({ body }))) as any);

    expect(status).toBe(422);
    expect(responseBody).toMatchObject({ success: false, errorCode: 'insufficient_credits' });
  });
});

describe('tool-name enum stays in sync with SUPPORTED_TOOLS', () => {
  // The contract schema's toolName enum and the handler's SUPPORTED_TOOLS are two
  // hand-maintained lists (schema can't import the handler's runtime module). If
  // they drift, the OpenAPI spec advertises a tool the handler rejects, or vice
  // versa. Assert parity so adding a tool to one without the other fails loudly.
  it('the contract enum matches the handler allowlist exactly', () => {
    expect([...ToolExecutionRequestSchema.shape.toolName.options].sort()).toEqual([...SUPPORTED_TOOLS].sort());
  });
});
