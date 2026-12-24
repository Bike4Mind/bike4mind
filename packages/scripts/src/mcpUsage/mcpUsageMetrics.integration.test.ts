import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Annotation, ApiKeyUsageLog, McpConfirmationModel, PublishedArtifact } from '@bike4mind/database';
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
  await PublishedArtifact.collection.deleteMany({});
  for (const publicId of ['page1', 'page2']) await page(publicId);
  await page('smoke-page');
});

const WINDOW = {
  from: new Date('2026-12-07T00:00:00Z'),
  to: new Date('2026-12-21T00:00:00Z'),
  excludeMcpClients: [SMOKE_MCP_CLIENT],
};
const at = (iso: string) => new Date(iso);
// Late enough that every comment's 7-day answer window has closed, unless a test says otherwise.
const NOW = at('2027-01-01T00:00:00Z');
const collect = (window = WINDOW, now = NOW) => collectMcpUsage(window, now);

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

// Only the fields the report reads; every test page is Alice's unless it says otherwise.
const page = (publicId: string, ownerId = 'alice') => PublishedArtifact.collection.insertOne({ publicId, ownerId });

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

    const report = await collect();
    expect(report.weeklyActiveUsers).toEqual([
      { week: '2026-12-07', users: 2, partial: false },
      { week: '2026-12-14', users: 1, partial: false },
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

    const report = await collect();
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

    const { errorsByTool } = await collect();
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
    const { p95LatencyByTool } = await collect();
    expect(p95LatencyByTool).toEqual([{ tool: 'whoami', calls: 20, p95Ms: 190 }]);
  });

  it('rates confirmation decisions, counting an approved action that then failed as approved', async () => {
    await confirmation('approved');
    await confirmation('failed');
    await confirmation('declined');
    await confirmation('expired');
    await confirmation('withdrawn');
    const { confirmations } = await collect();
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

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 2, followedByRepublish: 1, rate: 0.5, notYetDue: 0 });
  });

  it('counts an ignored comment on a page published before the window', async () => {
    const before = at('2026-12-01T10:00:00Z');
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1', timestamp: before });
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page2', timestamp: before });
    await comment({ publicId: 'page1' });
    await comment({ publicId: 'page2' });
    await call({
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'ok',
      mcpPage: 'page1',
      timestamp: at('2026-12-10T10:00:00Z'),
    });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 2, followedByRepublish: 1, rate: 0.5, notYetDue: 0 });
  });

  it("takes no ownership from another user's failed call on the page, so their comment still counts", async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    await call({
      userId: 'carol',
      keyId: 'k-carol',
      mcpTool: 'get_live_artifact',
      mcpOutcome: 'tool_error',
      mcpErrorCause: 'not_found',
      mcpPage: 'page1',
    });
    await comment({ publicId: 'page1', authorId: 'carol' });
    await call({
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'ok',
      mcpPage: 'page1',
      timestamp: at('2026-12-10T10:00:00Z'),
    });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 1, followedByRepublish: 1, rate: 1, notYetDue: 0 });
  });

  it("does not count a non-owner's republish after the window as the owner's answer", async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    await comment({ publicId: 'page1', createdAt: at('2026-12-18T10:00:00Z') });
    await call({
      userId: 'carol',
      keyId: 'k-carol',
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'ok',
      mcpPage: 'page1',
      timestamp: at('2026-12-22T10:00:00Z'),
    });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 1, followedByRepublish: 0, rate: 0, notYetDue: 0 });
  });

  it("treats an org manager working on someone else's page as a commenter, not an owner", async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    // Bob, an org manager, reads page1 through MCP (admitted by mayManagePublication), then comments on it.
    await call({ userId: 'bob', keyId: 'k-bob', mcpTool: 'get_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    await comment({ publicId: 'page1' });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 1, followedByRepublish: 0, rate: 0, notYetDue: 0 });
  });

  it("does not count a manager's republish as the owner's answer", async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    await comment({ publicId: 'page1', authorId: 'carol' });
    await call({
      userId: 'bob',
      keyId: 'k-bob',
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'ok',
      mcpPage: 'page1',
      timestamp: at('2026-12-10T10:00:00Z'),
    });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 1, followedByRepublish: 0, rate: 0, notYetDue: 0 });
  });

  it('leaves out a page only a manager worked on through MCP', async () => {
    await page('page3', 'dave');
    await call({ userId: 'bob', keyId: 'k-bob', mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page3' });
    await comment({ publicId: 'page3', authorId: 'carol' });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 0, followedByRepublish: 0, rate: 0, notYetDue: 0 });
  });

  it('counts a thread as one comment, not each reply', async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    const root = await comment({ publicId: 'page1' });
    await call({
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'ok',
      mcpPage: 'page1',
      timestamp: at('2026-12-10T10:00:00Z'),
    });
    // Bob thanks Alice after her republish; the reply needs no answer of its own.
    await comment({ publicId: 'page1', threadRootId: String(root.insertedId), createdAt: at('2026-12-11T10:00:00Z') });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 1, followedByRepublish: 1, rate: 1, notYetDue: 0 });
  });

  it('leaves comments on a smoke-run page out of the rate', async () => {
    await call({
      keyId: 'k-smoke',
      mcpClient: SMOKE_MCP_CLIENT,
      mcpTool: 'publish_live_artifact',
      mcpOutcome: 'ok',
      mcpPage: 'smoke-page',
    });
    await comment({ publicId: 'smoke-page' });

    const { republishAfterComment } = await collect();
    expect(republishAfterComment).toEqual({ comments: 0, followedByRepublish: 0, rate: 0, notYetDue: 0 });
  });

  it('counts a comment whose answer window is still open as notYetDue, not as unanswered', async () => {
    await call({ mcpTool: 'publish_live_artifact', mcpOutcome: 'ok', mcpPage: 'page1' });
    await comment({ publicId: 'page1', createdAt: at('2026-12-17T10:00:00Z') });

    const { republishAfterComment } = await collect(WINDOW, at('2026-12-18T12:00:00Z'));
    expect(republishAfterComment).toEqual({ comments: 0, followedByRepublish: 0, rate: 0, notYetDue: 1 });
  });

  it('includes a row exactly at from and leaves out one exactly at to', async () => {
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: WINDOW.from });
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: WINDOW.to });

    const { callsPerDayByTool } = await collect();
    expect(callsPerDayByTool).toEqual([{ day: '2026-12-07', tool: 'whoami', calls: 1 }]);
  });

  it('leaves tasks/* polling out of the tool tables and weekly users', async () => {
    await call({ mcpTool: 'generate_image', mcpOutcome: 'pending' });
    await call({ userId: 'bob', keyId: 'k-bob', mcpTool: 'tasks/get' });

    const report = await collect();
    expect(report.callsPerDayByTool).toEqual([{ day: '2026-12-08', tool: 'generate_image', calls: 1 }]);
    expect(report.p95LatencyByTool.map(r => r.tool)).toEqual(['generate_image']);
    expect(report.errorsByTool.map(r => r.tool)).toEqual(['generate_image']);
    expect(report.weeklyActiveUsers).toEqual([{ week: '2026-12-07', users: 1, partial: false }]);
  });

  it('marks a last week the window ends inside as partial', async () => {
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: at('2026-12-09T10:00:00Z') });
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: at('2026-12-15T10:00:00Z') });

    const { weeklyActiveUsers } = await collect({ ...WINDOW, to: at('2026-12-17T00:00:00Z') });
    expect(weeklyActiveUsers).toEqual([
      { week: '2026-12-07', users: 1, partial: false },
      { week: '2026-12-14', users: 1, partial: true },
    ]);
  });

  it('marks a week the window covers only in part', async () => {
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: at('2026-12-09T10:00:00Z') });
    await call({ mcpTool: 'whoami', mcpOutcome: 'ok', timestamp: at('2026-12-15T10:00:00Z') });

    const { weeklyActiveUsers } = await collect({ ...WINDOW, from: at('2026-12-09T00:00:00Z') });
    expect(weeklyActiveUsers).toEqual([
      { week: '2026-12-07', users: 1, partial: true },
      { week: '2026-12-14', users: 1, partial: false },
    ]);
  });
});
