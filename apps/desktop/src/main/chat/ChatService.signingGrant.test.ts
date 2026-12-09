import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatStreamEvent, ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import { PermissionRuleSet, compileRule, parseRule } from './permissions/rules';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';
import type { ApprovalPrompt, ToolContext, ToolDefinition } from './tools/types';

const signing = (overrides: Partial<ApprovalPrompt> = {}): ApprovalPrompt => ({
  detail: 'git commit',
  key: 'git-commit',
  askInAuto: true,
  askInFull: true,
  reasonCodes: ['git-signing'],
  stopCodes: { auto: ['git-signing'], full: ['git-signing'] },
  signingConsent: { folders: ['/repo'], stopCodes: { auto: [], full: [] } },
  ...overrides,
});

describe('ChatService signing grant', () => {
  let service: ChatService;
  let approvals: ApprovalGate;
  let store: SessionStore;
  let events: ChatStreamEvent[];
  let sessionsDirectory: string;
  let signingProjects: Set<string>;
  let saveFails: boolean;
  let grants: unknown[];
  let rules: PermissionRuleSet;
  const signal = new AbortController().signal;

  beforeEach(async () => {
    const testEvents: ChatStreamEvent[] = [];
    events = testEvents;
    approvals = new ApprovalGate();
    sessionsDirectory = await mkdtemp(join(tmpdir(), 'b4m-signing-grant-'));
    store = new SessionStore(sessionsDirectory, 'test-model');
    signingProjects = new Set();
    saveFails = false;
    grants = [];
    rules = new PermissionRuleSet([]);
    service = new ChatService({
      capabilities: {
        grant: async (grant: unknown) => {
          grants.push(grant);
        },
      } as unknown as ConstructorParameters<typeof ChatService>[0]['capabilities'],
      store,
      access: { list: async () => [] } as unknown as AccessStore,
      approvals,
      permissions: {
        rulesFor: async () => rules,
        rememberAllows: vi.fn(),
        invalidate: vi.fn(),
        projectRoot: async project => project,
        signingAllowed: async project => signingProjects.has(project),
        rememberProjectSigning: async project => {
          if (saveFails) throw new Error('disk full');
          signingProjects.add(project);
        },
      },
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () => ({}) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => testEvents.push(event),
    });
  });

  afterEach(async () => {
    service.dispose();
    await rm(sessionsDirectory, { recursive: true, force: true });
  });

  const chat = async (mode: 'auto' | 'full' = 'auto'): Promise<string> => {
    const { id } = await store.create('test-model');
    await service.setApprovalMode(id, mode);
    return id;
  };

  type AwaitApproval = (
    tool: ToolDefinition,
    call: ChatToolCall,
    context: ToolContext,
    sessionId: string,
    messageId: string,
    signal: AbortSignal,
    looping: boolean,
    directories?: { declined: string[]; granted: string[] },
    permissionScope?: { project: string | null; workingDirectory: string | null }
  ) => Promise<{ approval?: { decidedBy?: unknown } }>;

  const decide = (sessionId: string, prompt: ApprovalPrompt, cwd = '/repo', project: string | null = null) => {
    const tool = {
      schema: { name: 'bash_execute', description: 'x', parameters: { type: 'object', properties: {} } },
      approval: () => prompt,
      run: async () => 'ok',
    } as unknown as ToolDefinition;
    const call: ChatToolCall = { id: 'c1', name: 'bash_execute', input: { command: 'git commit' }, status: 'running' };
    const context = { roots: [cwd], workingDirectory: cwd, signal } as unknown as ToolContext;
    const awaitApproval = (service as unknown as { awaitApproval: AwaitApproval }).awaitApproval.bind(service);
    return awaitApproval(tool, call, context, sessionId, 'm1', signal, false, undefined, {
      project,
      workingDirectory: cwd,
    });
  };

  const cards = (): ChatToolCall[] =>
    events
      .map(event => (event.type === 'tool-start' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.status === 'awaiting-approval');

  /** Answers the next card with `answer` and returns the outcome. */
  const answerCard = async (
    sessionId: string,
    prompt: ApprovalPrompt,
    answer: Parameters<ApprovalGate['resolve']>[1],
    project: string | null = null
  ) => {
    const before = cards().length;
    const outcome = decide(sessionId, prompt, '/repo', project);
    const card = await vi.waitUntil(() => cards()[before], { timeout: 5000, interval: 5 });
    approvals.resolve(card.approvalId as string, answer);
    return outcome;
  };

  const grantIn = async (sessionId: string) => answerCard(sessionId, signing(), { decision: 'once', signing: 'chat' });

  it('lets the next signing call in the chat run in auto, recorded as the grant', async () => {
    const id = await chat();
    await grantIn(id);
    expect(approvals.signingGranted(id, '/repo')).toBe(true);
    const outcome = await decide(id, signing());
    expect(outcome.approval?.decidedBy).toEqual({ kind: 'signing-grant', scope: 'chat' });
    expect(cards()).toHaveLength(1);
  });

  it('still asks for a signing call with another stop, in another chat, or in another folder', async () => {
    const id = await chat();
    await grantIn(id);
    const other = signing({
      signingConsent: { folders: ['/repo'], askInAuto: true, stopCodes: { auto: ['env-file-read'], full: [] } },
    });
    await answerCard(id, other, { decision: 'deny' });
    await answerCard(await chat(), signing(), { decision: 'deny' });
    const before = cards().length;
    const elsewhere = decide(id, signing(), '/elsewhere');
    const card = await vi.waitUntil(() => cards()[before], { timeout: 5000, interval: 5 });
    approvals.resolve(card.approvalId as string, { decision: 'deny' });
    await elsewhere;
    expect(cards()).toHaveLength(4);
  });

  it('neither clears nor offers a grant for signing in a repository outside the chat folder', async () => {
    const id = await chat();
    await grantIn(id);
    const elsewhere = signing({
      signingConsent: { folders: ['/repo', '/other-repo'], stopCodes: { auto: [], full: [] } },
    });
    await answerCard(id, elsewhere, { decision: 'deny' });
    expect(cards()).toHaveLength(2);
    expect(cards()[1]?.approvalSigningGrant).toBeUndefined();
  });

  it('records a chat grant on the chat and a project grant on the project', async () => {
    const id = await chat();
    await grantIn(id);
    await answerCard(await chat(), signing(), { decision: 'once', signing: 'project' }, '/repo');
    expect(grants.map(grant => (grant as { subject: { kind: string } }).subject.kind)).toEqual(['session', 'project']);
    expect((grants[1] as { subject: unknown }).subject).toEqual({ kind: 'project', directory: '/repo' });
  });

  it('lets a project grant cover a new chat in the same project only', async () => {
    const id = await chat();
    await answerCard(id, signing(), { decision: 'once', signing: 'project' }, '/repo');
    expect(signingProjects.has('/repo')).toBe(true);
    expect(approvals.signingGranted(id, '/repo')).toBe(false);
    expect(cards()[0]?.approvalSigningGrant).toEqual({ project: '/repo' });
    const outcome = await decide(await chat(), signing(), '/repo', '/repo');
    expect(outcome.approval?.decidedBy).toEqual({ kind: 'signing-grant', scope: 'project' });
    await answerCard(await chat(), signing(), { decision: 'deny' }, '/other');
    expect(cards()).toHaveLength(2);
  });

  it('grants the chat instead when the project grant cannot be saved, and never a project without one', async () => {
    saveFails = true;
    const id = await chat();
    await answerCard(id, signing(), { decision: 'once', signing: 'project' }, '/repo');
    expect(signingProjects.size).toBe(0);
    expect(approvals.signingGranted(id, '/repo')).toBe(true);
    saveFails = false;
    const loose = await chat();
    await answerCard(loose, signing(), { decision: 'once', signing: 'project' });
    expect(signingProjects.size).toBe(0);
    expect(approvals.signingGranted(loose, '/repo')).toBe(true);
  });

  it('is not honored in Full access', async () => {
    const id = await chat('full');
    approvals.grantSigning(id, '/repo');
    await answerCard(id, signing(), { decision: 'deny' });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]?.approvalSigningGrant).toBeUndefined();
  });

  it('neither clears nor offers a grant past an ask rule', async () => {
    const parsed = parseRule('Bash(git commit:*)', { native: true });
    if (!parsed.ok) throw new Error(parsed.reason);
    const rule = compileRule(
      parsed.rule,
      'ask',
      { id: 'cc-user', label: 'Claude Code user', path: '/home/.claude/settings.json' },
      { home: '/home', root: '/repo', cwd: '/repo' }
    );
    if (!rule) throw new Error('The test ask rule could not be compiled.');
    rules = new PermissionRuleSet([rule]);
    const id = await chat();
    await answerCard(id, signing(), { decision: 'deny' });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]?.approvalSigningGrant).toBeUndefined();
  });

  it('ignores a signing answer on a card whose grant already cleared the signing', async () => {
    const id = await chat();
    await grantIn(id);
    const other = signing({
      signingConsent: { folders: ['/repo'], askInAuto: true, stopCodes: { auto: ['env-file-read'], full: [] } },
    });
    await answerCard(id, other, { decision: 'once', signing: 'project' }, '/repo');
    expect(cards()[1]?.approvalSigningGrant).toBeUndefined();
    expect(signingProjects.has('/repo')).toBe(false);
  });

  it('ignores a signing answer on a card that did not offer it', async () => {
    const id = await chat('full');
    await answerCard(id, signing(), { decision: 'once', signing: 'chat' });
    expect(approvals.signingGranted(id, '/repo')).toBe(false);
    const plain = await chat();
    await answerCard(plain, signing({ signingConsent: undefined, allowOnce: true }), {
      decision: 'once',
      signing: 'chat',
    });
    expect(approvals.signingGranted(plain, '/repo')).toBe(false);
  });
});
