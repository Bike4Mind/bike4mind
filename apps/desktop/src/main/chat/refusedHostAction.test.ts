import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatSession } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allowRefusedHost, MAX_REFUSED_HOSTS, refusedHostsOf } from './refusedHostAction';
import { SandboxNetworkStore } from './SandboxNetworkStore';

describe('refusedHostsOf', () => {
  it('keeps host names, once each, in ASCII', () => {
    expect(
      refusedHostsOf([
        'CDN.Example.com',
        'cdn.example.com',
        'b\u00fccher.example',
        '10.0.0.1',
        'localhost',
        '*.example.com',
      ])
    ).toEqual(['cdn.example.com', 'xn--bcher-kva.example']);
  });

  it(`keeps at most ${MAX_REFUSED_HOSTS} hosts`, () => {
    expect(MAX_REFUSED_HOSTS).toBe(50);
    const hosts = Array.from({ length: MAX_REFUSED_HOSTS + 1 }, (_, index) => `h${index}.example.com`);
    expect(refusedHostsOf(hosts.slice(0, MAX_REFUSED_HOSTS))).toHaveLength(MAX_REFUSED_HOSTS);
    expect(refusedHostsOf(hosts)).toEqual(hosts.slice(0, MAX_REFUSED_HOSTS));
  });

  it('is empty without a report', () => {
    expect(refusedHostsOf(undefined)).toEqual([]);
  });
});

describe('allowRefusedHost', () => {
  let directory: string;
  let store: SandboxNetworkStore;
  const project = '/work/project';

  const session = (overrides: Partial<ChatSession> = {}): ChatSession =>
    ({
      id: 's1',
      project: { directory: project, workingDirectory: '/work/project-worktree' },
      messages: [
        { id: 'm1', role: 'user', content: 'go' },
        {
          id: 'm2',
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'c1',
              name: 'bash_execute',
              input: { command: 'curl https://cdn.example.com' },
              status: 'done',
              refusedHosts: ['cdn.example.com', 'xn--bcher-kva.example'],
            },
          ],
        },
        { id: 'm3', role: 'user', content: 'why did that fail?' },
        { id: 'm4', role: 'assistant', content: 'The sandbox refused the host.' },
      ],
      ...overrides,
    }) as unknown as ChatSession;

  const sessionsWith = (value: ChatSession | null) => ({ get: vi.fn(async () => value) });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'b4m-refused-host-'));
    store = new SandboxNetworkStore(join(directory, 'sandbox-network.json'), true, async () => []);
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const projectHosts = async () => (await store.settings()).projects.find(entry => entry.project === project)?.hosts;

  it('adds the refused host to the chat project list, which the proxy then allows', async () => {
    const settings = await allowRefusedHost(sessionsWith(session()), store, 's1', 'c1', 'cdn.example.com');
    expect(settings.projects).toEqual([{ project, hosts: ['cdn.example.com'] }]);
    expect(settings.user).toEqual([]);
    expect((await store.effectiveAllowlist(project)).map(entry => entry.host)).toContain('cdn.example.com');
    expect((await store.effectiveAllowlist('/work/other')).map(entry => entry.host)).not.toContain('cdn.example.com');
  });

  it('finds the host on a later call that reused an earlier call id', async () => {
    const reused = session();
    reused.messages.push({
      id: 'm3',
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'bash_execute', input: {}, status: 'done', refusedHosts: ['second.example.com'] }],
    } as never);
    await allowRefusedHost(sessionsWith(reused), store, 's1', 'c1', 'second.example.com');
    expect(await projectHosts()).toEqual(['second.example.com']);
  });

  it('adds an internationalized host in its punycode form', async () => {
    await allowRefusedHost(sessionsWith(session()), store, 's1', 'c1', 'xn--bcher-kva.example');
    expect(await projectHosts()).toEqual(['xn--bcher-kva.example']);
  });

  it('adds a host once however often it is allowed', async () => {
    const sessions = sessionsWith(session());
    await allowRefusedHost(sessions, store, 's1', 'c1', 'cdn.example.com');
    await allowRefusedHost(sessions, store, 's1', 'c1', 'cdn.example.com');
    expect(await projectHosts()).toEqual(['cdn.example.com']);
  });

  it.each([
    ['a host the call did not refuse', 's1', 'c1', 'evil.example.com'],
    ['the Unicode form of a refused host', 's1', 'c1', 'b\u00fccher.example'],
    ['a wildcard over a refused host', 's1', 'c1', '*.example.com'],
    ['a call that does not exist', 's1', 'c9', 'cdn.example.com'],
  ])('refuses %s', async (_label, sessionId, callId, host) => {
    await expect(allowRefusedHost(sessionsWith(session()), store, sessionId, callId, host)).rejects.toThrow(
      'Only a host the sandbox refused'
    );
    expect(await projectHosts()).toBeUndefined();
  });

  it('refuses a chat that has no project', async () => {
    await expect(
      allowRefusedHost(sessionsWith(session({ project: undefined })), store, 's1', 'c1', 'cdn.example.com')
    ).rejects.toThrow('no project');
    expect((await store.settings()).projects).toEqual([]);
  });

  it('refuses a chat that no longer exists', async () => {
    await expect(allowRefusedHost(sessionsWith(null), store, 's1', 'c1', 'cdn.example.com')).rejects.toThrow(
      'no longer exists'
    );
  });

  it.each([
    [5, 'c1', 'cdn.example.com'],
    ['s1', null, 'cdn.example.com'],
    ['s1', 'c1', { host: 'cdn.example.com' }],
  ])('refuses arguments that are not text: %j %j %j', async (sessionId, callId, host) => {
    const sessions = sessionsWith(session());
    await expect(allowRefusedHost(sessions, store, sessionId, callId, host)).rejects.toThrow('Unknown refused host');
    expect(sessions.get).not.toHaveBeenCalled();
  });
});
