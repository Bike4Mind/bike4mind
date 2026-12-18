import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Annotation, ApiKeyUsageLog, McpConfirmationModel } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { collectMcpUsage, SMOKE_MCP_CLIENT } from './mcpUsageMetrics';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await ApiKeyUsageLog.collection.deleteMany({});
  await Annotation.collection.deleteMany({});
  await McpConfirmationModel.collection.deleteMany({});
});

const WINDOW = {
  from: new Date('2026-12-07T00:00:00Z'),
  to: new Date('2026-12-21T00:00:00Z'),
  excludeMcpClients: [SMOKE_MCP_CLIENT],
};
const at = (iso: string) => new Date(iso);

const call = (fields: Record<string, unknown>) =>
  ApiKeyUsageLog.collection.insertOne({
    keyId: 'k-alice',
    userId: 'alice',
    ipAddress: '127.0.0.1',
    endpoint: '/api/mcp',
    method: 'POST',
    statusCode: 200,
    responseTime: 100,
    source: 'mcp',
    mcpClient: 'claude-code',
    timestamp: at('2026-12-08T10:00:00Z'),
    ...fields,
  });

const comment = (fields: Record<string, unknown>) =>
  Annotation.collection.insertOne({
    publicId: 'page1',
    kind: 'comment',
    authorId: 'bob',
    authorDisplayName: 'Bob',
    body: 'hi',
    deletedAt: null,
    createdAt: at('2026-12-09T10:00:00Z'),
    ...fields,
  });

const confirmation = (status: string, fields: Record<string, unknown> = {}) =>
  McpConfirmationModel.collection.insertOne({
    _id: new mongoose.Types.ObjectId().toHexString() as never,
    userId: 'alice',
    credentialKeyId: 'k-alice',
    operation: 'updateSettings',
    status,
    createdAt: at('2026-12-09T10:00:00Z'),
    ...fields,
  });

describe('collectMcpUsage', () => {
  it('counts weekly active users and calls per day by tool from hosted rows only', async () => {
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok' });
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: at('2026-12-08T11:00:00Z') });
    await call({ userId: 'bob', keyId: 'k-bob', mcpTool: 'list_live_artifacts', mcpOutcome: 'ok' });
    await call({ userId: 'carol', mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: at('2026-12-15T10:00:00Z') });
    // A route a tool dispatched: mcp source, no tool stamp. Not a hosted call.
    await call({ userId: 'dave', endpoint: '/api/v1/me' });
    // Outside the window.
    await call({ userId: 'erin', mcpTool: 'whoami', timestamp: at('2026-11-01T10:00:00Z') });

    const report = await collectMcpUsage(WINDOW);
    expect(report.weeklyActiveUsers).toEqual([
      { week: '2026-12-07', users: 2 },
      { week: '2026-12-14', users: 1 },
    ]);
    expect(report.callsPerDayByTool).toEqual([
      { day: '2026-12-08', tool: 'list_live_artifacts', calls: 1 },
      { day: '2026-12-08', tool: 'whoami', calls: 2 },
      { day: '2026-12-15', tool: 'whoami', calls: 1 },
    ]);
  });

  it('leaves out every row of a key the smoke client used', async () => {
    await call({ keyId: 'k-smoke', mcpClient: SMOKE_MCP_CLIENT, mcpTool: 'whoami', mcpOutcome: 'ok' });
    // Same key under another client name still belongs to the smoke run.
    await call({ keyId: 'k-smoke', mcpClient: 'hosted', mcpTool: 'whoami', mcpOutcome: 'tool_error' });
    await confirmation('declined', { credentialKeyId: 'k-smoke' });
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok' });

    const report = await collectMcpUsage(WINDOW);
    expect(report.excludedKeys).toBe(1);
    expect(report.callsPerDayByTool).toEqual([{ day: '2026-12-08', tool: 'whoami', calls: 1 }]);
    expect(report.confirmations.declined).toBe(0);
    expect(report.errorsByTool[0]).toMatchObject({ tool: 'whoami', errors: 0 });
  });

  it('reports error rate by tool and cause with missing-scope errors split out', async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok' });
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'tool_error', mcpErrorCause: 'missing_scope' });
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'tool_error', mcpErrorCause: 'conflict' });
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'needs_confirmation' });
    await call({ mcpOutcome: 'protocol_error', mcpErrorCause: 'rate_limited' });

    const { errorsByTool } = await collectMcpUsage(WINDOW);
    expect(errorsByTool).toEqual(
      expect.arrayContaining([
        {
          tool: 'publish_live_artifact',
          calls: 4,
          errors: 2,
          errorRate: 0.5,
          missingScopeErrors: 1,
          missingScopeRate: 0.25,
          byCause: { missing_scope: 1, conflict: 1 },
        },
        expect.objectContaining({ tool: '(refused before a tool ran)', errors: 1, byCause: { rate_limited: 1 } }),
      ])
    );
  });

  it('computes nearest-rank p95 latency per tool', async () => {
    for (let ms = 1; ms <= 20; ms++) await call({ mcpTool: 'whoami', mcpOutcome: 'ok', responseTime: ms * 10 });
    const { p95LatencyByTool } = await collectMcpUsage(WINDOW);
    expect(p95LatencyByTool).toEqual([{ tool: 'whoami', calls: 20, p95Ms: 190 }]);
  });

  it('rates confirmation decisions, counting an approved action that then failed as approved', async () => {
    await confirmation('approved');
    await confirmation('failed');
    await confirmation('declined');
    await confirmation('expired');
    await confirmation('withdrawn');
    const { confirmations } = await collectMcpUsage(WINDOW);
    expect(confirmations).toMatchObject({ approved: 2, declined: 1, expired: 1, withdrawn: 1 });
    expect(confirmations.approveRate).toBeCloseTo(2 / 3);
    expect(confirmations.declineRate).toBeCloseTo(1 / 3);
  });

  it("rates republish after another person's comment, ignoring the owner's own comments", async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page2' });
    // Bob comments on both pages; Alice answers page1 within the window, and comments on page1 herself.
    await comment({ publicId: 'page1' });
    await comment({ publicId: 'page2' });
    await comment({ publicId: 'page1', authorId: 'alice' });
    await call({
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'needs_confirmation',
      mcpPage: 'page1',
      timestamp: at('2026-12-10T10:00:00Z'),
    });
    // Too late for page2's comment.
    await call({
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'ok',
      mcpPage: 'page2',
      timestamp: at('2026-12-20T10:00:00Z'),
    });

    const { republishAfterComment } = await collectMcpUsage(WINDOW);
    expect(republishAfterComment).toEqual({ comments: 2, followedByRepublish: 1, rate: 0.5 });
  });
});
