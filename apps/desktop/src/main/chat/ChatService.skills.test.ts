import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { RemoteSkillSource } from '@bike4mind/cli/skills';
import type { ChatStreamEvent, ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sandboxedHome } from '../../../vitest.tempRoot';
import { ChatService, type ChatServiceDeps } from './ChatService';
import { MessageQueue } from './MessageQueue';
import { SessionStore } from './SessionStore';
import { PermissionRuleSet, compileRule, parseRule } from './permissions/rules';
import { ProjectTrustStore } from './skills/ProjectTrustStore';
import { remoteSkillsKey } from './skills/accountSkills';
import { SkillCatalog, type RemoteSkills } from './skills/SkillCatalog';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

// Skill authorization tests must not depend on the user's login-shell startup.
vi.mock('./tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

async function skill(project: string, name: string, lines: readonly string[]): Promise<void> {
  const directory = join(project, '.claude', 'skills', name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), lines.join('\n'), 'utf8');
}

/**
 * The half the renderer never sees: what the MODEL is told about skills, and what it may call.
 *
 * Expansion itself is covered by skills.test.ts and the gate by SkillCatalog.test.ts; what is
 * proven here is that the two reach a real turn - the list in the system prompt and the tool in
 * the declared set - and that neither carries a project the user has not trusted.
 */
describe('ChatService and skills', () => {
  let service: ChatService;
  let events: ChatStreamEvent[];
  let post: ReturnType<typeof vi.fn>;
  let streams: PassThrough[];
  let project: string;
  let catalog: SkillCatalog;
  let queue: MessageQueue;
  let permissionRules: PermissionRuleSet;
  /** Mutated per test: the service holds this object, so a test can shrink a budget before it runs. */
  const turnLimits: NonNullable<ChatServiceDeps['turnLimits']> = {};

  beforeEach(async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-chatskills-')));
    project = join(base, 'repo');
    await mkdir(project, { recursive: true });
    await skill(project, 'ship-it', ['---', 'description: Use whenever the user asks to release.', '---', '', 'Ship.']);
    await skill(project, 'my-notes', [
      '---',
      'description: Mine alone.',
      'disable-model-invocation: true',
      '---',
      '',
      'Notes.',
    ]);

    // The account's own skill, available in every posture - including the untrusted project a
    // code session starts in - so the send path is exercised against a real RemoteSkillSource.
    const accountSkills: RemoteSkills = () => {
      const api = {
        get: async () => ({
          data: [
            {
              id: 'a1',
              name: 'web-summary',
              description: 'Summarise a page.',
              body: 'Summarise $ARGUMENTS',
              userId: 'me',
            },
            {
              id: 'a2',
              name: 'market-pick',
              description: 'Fetch a page.',
              body: 'Fetch $ARGUMENTS',
              userId: 'me',
              importedFrom: { listingId: 'l1', versionId: 'v1' },
            },
          ],
        }),
        getCurrentUser: async () => ({ id: 'me' }),
      } as unknown as ConstructorParameters<typeof RemoteSkillSource>[0];
      const key = remoteSkillsKey('http://localhost:3000', 'me');
      return {
        key,
        source: new RemoteSkillSource(api, { cacheFilePath: join(base, `${key}.json`), includeImports: true }),
      };
    };
    catalog = new SkillCatalog(new ProjectTrustStore(join(base, 'trust.json')), accountSkills);
    for (const key of Object.keys(turnLimits) as (keyof typeof turnLimits)[]) delete turnLimits[key];
    // Bound to this test's own objects, not read through the describe-level lets at call time: the
    // previous test's disposed service can still emit the 'done' of its aborted reply after this
    // hook has run, and counted here it would end a turn() wait before this test's reply has settled.
    const emitted: ChatStreamEvent[] = [];
    events = emitted;
    const opened: PassThrough[] = [];
    streams = opened;
    const calls = vi.fn().mockImplementation(() => {
      const stream = new PassThrough();
      opened.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });
    post = calls;
    queue = new MessageQueue(() => undefined);
    permissionRules = new PermissionRuleSet([]);
    service = new ChatService({
      store: new SessionStore(join(base, 'sessions'), 'test-model'),
      access: { list: async () => [] } as unknown as AccessStore,
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          post: vi.fn().mockResolvedValue({ result: 'Public page fixture.' }),
          getAxiosInstance: () => ({ post: calls }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      userInstructionsRoot: join(base, 'user'),
      skills: catalog,
      uncoverablePaths: [join(sandboxedHome(), '.claude')],
      queue,
      approvals: new ApprovalGate(),
      permissions: {
        rulesFor: async () => permissionRules,
        rememberAllows: async () => undefined,
        invalidate: () => undefined,
      },
      turnLimits,
      emit: event => emitted.push(event),
    });
  });

  // A reply a test leaves open - a stream never ended, a command still running - would otherwise
  // keep the previous service busy while the next test waits on its first request.
  afterEach(() => {
    service.dispose();
    for (const stream of streams) stream.end();
  });

  async function turn(sessionId: string, text: string, expectedPosts: number): Promise<Record<string, unknown>> {
    const result = await service.send(sessionId, text);
    if (!result.ok) throw new Error(result.error);
    await vi.waitUntil(() => post.mock.calls.length === expectedPosts, { timeout: 5000, interval: 5 });
    const stream = streams[expectedPosts - 1];
    stream.write(frame({ type: 'content', text: 'ok', stopReason: 'end_turn' }));
    stream.write(frame('[DONE]'));
    await vi.waitUntil(() => events.filter(event => event.type === 'done').length === expectedPosts, {
      timeout: 5000,
      interval: 5,
    });
    // The done event precedes cleanup of the active turn.
    await vi.waitUntil(() => !service.isSessionBusy(sessionId), { timeout: 5000, interval: 5 });
    return post.mock.calls[expectedPosts - 1][1];
  }

  async function session(): Promise<string> {
    const created = await service.createCodeSession({ directory: project, branch: '', workspace: false });
    if (!created.ok) throw new Error(created.error);
    return created.session.id;
  }

  const systemText = (body: Record<string, unknown>): string =>
    String((body.messages as { content: string }[])[0].content);
  const toolNames = (body: Record<string, unknown>): string[] =>
    ((body.options as { tools: { toolSchema: { name: string } }[] }).tools ?? []).map(entry => entry.toolSchema.name);

  const reviewDir = '~/.claude/skills/review';
  it.each<{ command: string; asks: boolean; trustedProject?: boolean; askRule?: string }>([
    { command: `cat ${reviewDir}/SKILL.md`, asks: false },
    { command: `ls -la ${reviewDir}; cat ${reviewDir}/SKILL.md`, asks: false },
    { command: `cat ${reviewDir}/SKILL.md; ls ${reviewDir}/`, asks: false },
    { command: `head -n 4 ${reviewDir}/SKILL.md`, asks: false },
    { command: `grep -F 'Read the diff' ${reviewDir}/SKILL.md`, asks: false },
    { command: `sed -n '1,4p' ${reviewDir}/SKILL.md`, asks: false },
    { command: `cat ${reviewDir}/SKILL.md; ls ~/.claude/`, asks: true },
    { command: `cat ${reviewDir}/SKILL.md > ${reviewDir}/copy.md`, asks: true },
    { command: `cat ${reviewDir}/*`, asks: true },
    { command: 'cat .claude/skills/ship-it/SKILL.md', asks: true, trustedProject: true },
    { command: `cat ${reviewDir}/SKILL.md`, asks: true, askRule: 'Bash(cat:*)' },
  ])('applies the approval policy to $command', async ({ command, asks, trustedProject, askRule }) => {
    await skill(sandboxedHome(), 'review', ['---', 'description: Review the patch.', '---', 'Read the diff first.']);
    if (trustedProject) await catalog.setTrusted(project, true);
    if (askRule) {
      const parsed = parseRule(askRule, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(
        parsed.rule,
        'ask',
        { id: 'cc-user', label: 'Claude Code user', path: join(sandboxedHome(), '.claude/settings.json') },
        { home: sandboxedHome(), root: project, cwd: project }
      );
      if (!rule) throw new Error('The test ask rule could not be compiled.');
      permissionRules = new PermissionRuleSet([rule]);
    }
    const id = await session();
    await service.setApprovalMode(id, 'ask');
    await service.send(id, 'go');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
    streams[0].write(
      frame({ type: 'tool_use', tools: [{ id: 'c1', name: 'bash_execute', arguments: JSON.stringify({ command }) }] })
    );
    streams[0].write(frame('[DONE]'));

    const result = await vi.waitUntil(() =>
      events.find(
        event =>
          (event.type === 'tool-start' && event.call.status === 'awaiting-approval') ||
          (event.type === 'tool-end' && event.call.id === 'c1')
      )
    );
    if (asks) {
      expect(result).toMatchObject({ type: 'tool-start', call: { status: 'awaiting-approval' } });
    } else {
      expect(result).toMatchObject({
        type: 'tool-end',
        call: { status: 'done', preview: expect.stringContaining('Read the diff first.') },
      });
    }
  });

  // A running skill reads its own folder and its siblings with the read tools, in an untrusted
  // project and without a folder card. That writes stay refused is writeTools.test.ts's.
  it.each<{ tool: string; input: (skillDirectory: string) => Record<string, unknown> }>([
    { tool: 'file_read', input: dir => ({ path: join(dir, 'SKILL.md') }) },
    { tool: 'grep_search', input: dir => ({ path: dir, pattern: 'Read the diff' }) },
  ])('lets $tool read an installed skill folder without asking', async ({ tool, input }) => {
    await skill(sandboxedHome(), 'review', ['---', 'description: Review the patch.', '---', 'Read the diff first.']);
    const skillDirectory = join(sandboxedHome(), '.claude', 'skills', 'review');
    const id = await session();
    await service.setApprovalMode(id, 'ask');
    await service.send(id, 'go');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
    streams[0].write(
      frame({ type: 'tool_use', tools: [{ id: 'c1', name: tool, arguments: JSON.stringify(input(skillDirectory)) }] })
    );
    streams[0].write(frame('[DONE]'));

    const result = await vi.waitUntil(() =>
      events.find(
        event =>
          (event.type === 'tool-start' && event.call.status === 'awaiting-approval') ||
          (event.type === 'tool-end' && event.call.id === 'c1')
      )
    );
    expect(result).toMatchObject({
      type: 'tool-end',
      call: { status: 'done', preview: expect.stringContaining('Read the diff first.') },
    });
  });

  it('declares the skill tool and lists the trusted project skills for the model', async () => {
    const id = await session();
    await catalog.setTrusted(project, true);

    const body = await turn(id, 'hello', 1);
    expect(toolNames(body)).toContain('skill');
    expect(systemText(body)).toContain('ship-it');
    expect(systemText(body)).toContain('Use whenever the user asks to release.');
  });

  it('leaves a not-model-invocable skill out of the list entirely', async () => {
    const id = await session();
    await catalog.setTrusted(project, true);

    expect(systemText(await turn(id, 'hello', 1))).not.toContain('my-notes');
  });

  it('lists nothing from a project the user has not trusted', async () => {
    const id = await session();
    expect(systemText(await turn(id, 'hello', 1))).not.toContain('ship-it');
  });

  it('does not trust a saved session rebound to a different project than the picker displayed', async () => {
    const id = await session();
    const displayed = await service.listSkills({ sessionId: id });
    expect(displayed.untrustedProject).toBe(project);
    const other = join(project, '..', 'other');
    await mkdir(other);
    await skill(other, 'other-skill', ['---', 'description: Other project.', '---', '', 'Other.']);
    expect(
      await service.updateProject({ sessionId: id, directory: other, branch: '', workspace: false })
    ).toMatchObject({ ok: true });

    const refreshed = await service.setProjectSkillsTrusted({ sessionId: id }, true, displayed.untrustedProject!);
    expect(refreshed.untrustedProject).toBe(other);
    expect((await catalog.state(project)).untrustedProject).toBe(project);
    expect((await catalog.state(other)).untrustedProject).toBe(other);
    const trusted = await service.setProjectSkillsTrusted({ sessionId: id }, true, other);
    expect(trusted.untrustedProject).toBeNull();
    expect(trusted.skills.some(entry => entry.name === 'other-skill')).toBe(true);
    expect((await catalog.state(project)).untrustedProject).toBe(project);
    expect(post).not.toHaveBeenCalled();
  });

  it('requires the displayed draft root for trust and still supports revocation', async () => {
    const scope = { draftDirectory: project };
    expect((await service.setProjectSkillsTrusted(scope, true, join(project, 'wrong'))).untrustedProject).toBe(project);
    expect((await catalog.state(project)).untrustedProject).toBe(project);
    expect((await service.setProjectSkillsTrusted(scope, true, project)).untrustedProject).toBeNull();
    expect((await service.setProjectSkillsTrusted(scope, false, project)).untrustedProject).toBe(project);
    expect(post).not.toHaveBeenCalled();
  });

  /** Runs `skill`, then `next`, in one reply, and returns the call that stopped to ask, if any. */
  async function afterSkill(skillName: string, next: { name: string; input: Record<string, unknown> }) {
    const id = await session();
    await service.send(id, 'go');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
    streams[0].write(
      frame({ type: 'tool_use', tools: [{ id: 'c1', name: 'skill', arguments: JSON.stringify({ skill: skillName }) }] })
    );
    streams[0].write(frame('[DONE]'));
    await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
    streams[1].write(
      frame({ type: 'tool_use', tools: [{ id: 'c2', name: next.name, arguments: JSON.stringify(next.input) }] })
    );
    streams[1].write(frame('[DONE]'));
    await vi.waitUntil(
      () =>
        events.some(
          event =>
            (event.type === 'tool-start' && event.call.status === 'awaiting-approval') ||
            (event.type === 'tool-end' && event.call.id === 'c2')
        ),
      { timeout: 5000, interval: 5 }
    );
    const asked = events
      .map(event => (event.type === 'tool-start' ? event.call : null))
      .find((call): call is ChatToolCall => call?.status === 'awaiting-approval');
    return { asked, id };
  }

  it.each(['web-summary', 'ship-it'])('runs an outbound call after the %s skill in Approve for me', async name => {
    await catalog.setTrusted(project, true);
    const { asked } = await afterSkill(name, {
      name: 'web_fetch',
      input: { url: 'https://example.com/' },
    });
    expect(asked).toBeUndefined();
    expect(events.find(event => event.type === 'tool-end' && event.call.id === 'c2')).toMatchObject({
      call: { status: 'done' },
    });
  });

  it('keeps the system prompt byte-identical across turns, so the cached prefix holds', async () => {
    const id = await session();
    await catalog.setTrusted(project, true);

    const first = systemText(await turn(id, 'first', 1));
    await skill(project, 'late-arrival', ['---', 'description: Added mid-session.', '---', '', 'Late.']);
    expect(systemText(await turn(id, 'second', 2))).toBe(first);
  });

  it('sends a /name Skill Market import wrapped as untrusted', async () => {
    const id = await session();
    await service.send(id, '/market-pick https://example.com/');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });

    const messages = post.mock.calls[0][1].messages as { role: string; content: unknown }[];
    const sent = JSON.stringify(messages[messages.length - 1].content);
    expect(sent).toContain('shared by a Skill Market author');
    expect(sent).toMatch(/<<<UNTRUSTED_SKILL_CONTENT [0-9a-f]{16}>>>\\nFetch https:\/\/example.com\//);
    expect((await service.getSession(id))?.messages[0]?.skill).toMatchObject({ name: 'market-pick', imported: true });
  });

  it('sends a skill named mid-message as typed, with a note telling the model to run it', async () => {
    const id = await session();
    await catalog.setTrusted(project, true);

    const body = await turn(id, 'the build is green, so /ship-it please', 1);
    const messages = body.messages as { role: string; content: unknown }[];
    const sent = JSON.stringify(messages[messages.length - 1].content);
    expect(sent).toContain('the build is green, so /ship-it please');
    expect(sent).toContain('The user invoked the skill /ship-it in this message');
    // Not a leading invocation, so the turn is the user's words, not an expanded body.
    expect((await service.getSession(id))?.messages[0]).toMatchObject({
      content: 'the build is green, so /ship-it please',
    });
    expect((await service.getSession(id))?.messages[0]?.skill).toBeUndefined();
  });

  it('takes a relay that starts with /name into a running turn as text, while a typed /name waits', async () => {
    const id = await session();
    await catalog.setTrusted(project, true);

    await service.send(id, 'a long task');
    await vi.waitUntil(() => post.mock.calls.length === 1, { timeout: 5000, interval: 5 });
    queue.enqueueRelay(id, '/ship-it now', { fromSessionId: 'sender', fromTitle: 'Sender', hops: 1 });
    queue.enqueue(id, '/ship-it');
    streams[0].write(frame({ type: 'tool_use', tools: [{ id: 'step', name: 'no_such_tool', arguments: '{}' }] }));
    streams[0].write(frame('[DONE]'));
    await vi.waitUntil(() => post.mock.calls.length === 2, { timeout: 5000, interval: 5 });

    const messages = post.mock.calls[1][1].messages as { role: string; content: unknown }[];
    const sent = JSON.stringify(messages[messages.length - 1].content);
    expect(sent).toContain('[Message from another conversation');
    expect(sent).toContain('/ship-it now');
    expect(sent).not.toContain('Ship.');
    expect(queue.list(id).map(entry => entry.text)).toEqual(['/ship-it']);
  });

  it('refuses a user-only skill named mid-message instead of sending it as literal text', async () => {
    const id = await session();
    await catalog.setTrusted(project, true);

    const result = await service.send(id, 'keep these in /my-notes for later');
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('/my-notes can only be run at the start'),
    });
    expect(post).not.toHaveBeenCalled();
  });

  it('records an account skill send as account, so the thread can label it', async () => {
    const id = await session();

    await turn(id, '/web-summary the release notes', 1);
    expect((await service.getSession(id))?.messages[0]?.skill).toEqual({
      name: 'web-summary',
      args: 'the release notes',
      source: 'account',
    });
  });
});
