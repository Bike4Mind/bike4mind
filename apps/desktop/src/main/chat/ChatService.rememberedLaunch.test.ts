import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatStreamEvent, ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';
import type { ApprovalPrompt, ToolContext, ToolDefinition } from './tools/types';

type Launch = { directory: string; command: string; script?: string };

const launchKey = (launch: Launch) => [launch.directory, launch.command, launch.script ?? ''].join('\x00');

const DEV: Launch = { directory: '/work/app', command: 'pnpm dev', script: 'electron-vite dev' };

/** The prompt app_launch builds: asks in Ask and Approve for me, and no ordinary allowance remembers it. */
const launchPrompt = (launch: Launch): ApprovalPrompt => ({
  detail: `$ ${launch.command}\n\nin ${launch.directory}`,
  key: `app_launch\x00${launchKey(launch)}`,
  launch,
  reasons: ['It runs outside the shell sandbox.'],
  reasonCodes: ['sandbox-escape'],
  stopCodes: { auto: ['sandbox-escape'], full: [] },
  effects: ['escape'],
  askInAuto: true,
  sandboxed: false,
  allowOnce: true,
});

describe('ChatService remembered app launches', () => {
  let service: ChatService;
  let approvals: ApprovalGate;
  let store: SessionStore;
  let events: ChatStreamEvent[];
  let sessionsDirectory: string;
  let sessionId: string;
  let remembered: Set<string>;
  let rememberLaunch: ReturnType<typeof vi.fn<(launch: Launch) => Promise<void>>>;
  const signal = new AbortController().signal;

  beforeEach(async () => {
    const testEvents: ChatStreamEvent[] = [];
    events = testEvents;
    remembered = new Set();
    rememberLaunch = vi.fn(async (launch: Launch) => {
      remembered.add(launchKey(launch));
    });
    approvals = new ApprovalGate();
    sessionsDirectory = await mkdtemp(join(tmpdir(), 'b4m-remembered-launch-'));
    store = new SessionStore(sessionsDirectory, 'test-model');
    service = new ChatService({
      store,
      access: { list: async () => [] } as unknown as AccessStore,
      approvals,
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () => ({}) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: (event: ChatStreamEvent) => testEvents.push(event),
      permissions: {
        rulesFor: async () => undefined,
        rememberAllows: async () => undefined,
        invalidate: () => undefined,
        rememberLaunch,
        isLaunchRemembered: async (launch: Launch) => remembered.has(launchKey(launch)),
      },
    } as unknown as ConstructorParameters<typeof ChatService>[0]);
    sessionId = (await store.create('test-model')).id;
    await service.setApprovalMode(sessionId, 'auto');
  });

  afterEach(async () => {
    service.dispose();
    await store.delete(sessionId);
    await rm(sessionsDirectory, { recursive: true, force: true });
  });

  type Outcome = { approval?: { decidedBy?: unknown }; settled?: ChatToolCall };
  type AwaitApproval = (
    tool: ToolDefinition,
    call: ChatToolCall,
    context: ToolContext,
    sessionId: string,
    messageId: string,
    signal: AbortSignal,
    looping: boolean
  ) => Promise<Outcome>;

  const run = (launch: Launch): Promise<Outcome> => {
    const tool = {
      schema: { name: 'app_launch', description: 'x', parameters: { type: 'object', properties: {} } },
      approval: () => launchPrompt(launch),
      run: async () => 'ok',
    } as unknown as ToolDefinition;
    const call: ChatToolCall = { id: 'c1', name: 'app_launch', input: { command: launch.command }, status: 'running' };
    const context = { roots: [], signal } as unknown as ToolContext;
    const awaitApproval = (service as unknown as { awaitApproval: AwaitApproval }).awaitApproval.bind(service);
    return awaitApproval(tool, call, context, sessionId, 'm1', signal, false);
  };

  const cards = (): ChatToolCall[] =>
    events
      .map(event => (event.type === 'tool-start' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.status === 'awaiting-approval');

  /** Runs the launch, waits for its card, and answers it. */
  const askAndAnswer = async (launch: Launch, answer: Parameters<ApprovalGate['resolve']>[1]) => {
    const before = cards().length;
    const outcome = run(launch);
    const card = await vi.waitUntil(() => cards()[before], { timeout: 5000, interval: 5 });
    approvals.resolve(card.approvalId as string, answer);
    return { outcome: await outcome, card };
  };

  it('offers to remember the launch on its card', async () => {
    const { card } = await askAndAnswer(DEV, { decision: 'once' });

    expect(card.approvalLaunch).toEqual({ directory: DEV.directory, command: DEV.command });
    expect(rememberLaunch).not.toHaveBeenCalled();
  });

  it('keeps the launch on a card of its own, never batched or answered from the menu bar', async () => {
    const { card } = await askAndAnswer(DEV, { decision: 'once' });

    expect(card.approvalInAppOnly).toBe(true);
  });

  it('runs a launch without a card in Full access', async () => {
    await service.setApprovalMode(sessionId, 'full');

    const outcome = await run(DEV);

    expect(cards()).toHaveLength(0);
    expect(outcome.approval?.decidedBy).toEqual({ kind: 'mode', mode: 'full' });
  });

  it.each(['ask'] as const)(
    'does not offer to remember a launch in %s mode, where it would never apply',
    async mode => {
      await service.setApprovalMode(sessionId, mode);

      const { card } = await askAndAnswer(DEV, { decision: 'once' });

      expect(card.approvalLaunch).toBeUndefined();
    }
  );

  it('saves nothing when an answer asks to remember a launch on a card that never offered it', async () => {
    await service.setApprovalMode(sessionId, 'ask');

    const { outcome } = await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });

    expect(rememberLaunch).not.toHaveBeenCalled();
    expect(outcome.approval?.decidedBy).toEqual({ kind: 'user', answer: 'once' });
  });

  it('remembers the launch the user allowed for the project, and says so on the record', async () => {
    const { outcome } = await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });

    expect(rememberLaunch).toHaveBeenCalledWith(DEV);
    expect(outcome.approval?.decidedBy).toEqual({
      kind: 'user',
      answer: 'once',
      launch: { directory: DEV.directory, command: DEV.command },
    });
  });

  it('runs a remembered launch without a card', async () => {
    await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });
    const asked = cards().length;

    const outcome = await run(DEV);

    expect(cards()).toHaveLength(asked);
    expect(outcome.settled).toBeUndefined();
    expect(outcome.approval?.decidedBy).toEqual({
      kind: 'remembered-launch',
      directory: DEV.directory,
      command: DEV.command,
    });
  });

  it('asks again when the command changes', async () => {
    await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });

    await askAndAnswer({ ...DEV, command: 'pnpm exec electron-vite dev' }, { decision: 'deny' });

    expect(cards()).toHaveLength(2);
  });

  it('asks again when the project changes', async () => {
    await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });

    await askAndAnswer({ ...DEV, directory: '/work/other-app' }, { decision: 'deny' });

    expect(cards()).toHaveLength(2);
  });

  it('asks again when the script it runs was edited', async () => {
    await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });

    await askAndAnswer({ ...DEV, script: 'electron-vite dev --host' }, { decision: 'deny' });

    expect(cards()).toHaveLength(2);
  });

  it('asks again once the launch is revoked', async () => {
    await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });
    remembered.delete(launchKey(DEV));

    await askAndAnswer(DEV, { decision: 'deny' });

    expect(cards()).toHaveLength(2);
  });

  it('still asks in Ask mode, which asks about everything', async () => {
    await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });
    await service.setApprovalMode(sessionId, 'ask');

    await askAndAnswer(DEV, { decision: 'deny' });

    expect(cards()).toHaveLength(2);
  });

  it('remembers nothing when the user declines', async () => {
    await askAndAnswer(DEV, { decision: 'deny', rememberLaunch: true });

    expect(rememberLaunch).not.toHaveBeenCalled();
  });

  it('does not stop the run when saving fails, and the next launch asks again', async () => {
    rememberLaunch.mockRejectedValueOnce(new Error('disk full'));

    const { outcome } = await askAndAnswer(DEV, { decision: 'once', rememberLaunch: true });

    expect(outcome.settled).toBeUndefined();
    expect(outcome.approval?.decidedBy).toEqual({ kind: 'user', answer: 'once' });
    await askAndAnswer(DEV, { decision: 'deny' });
    expect(cards()).toHaveLength(2);
  });
});
