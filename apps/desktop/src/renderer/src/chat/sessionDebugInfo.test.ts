import { describe, expect, it } from 'vitest';
import {
  formatParentChainLine,
  formatSessionDebugInfo,
  type SessionDebugInfoInput,
  type SubSessionDebugFacts,
} from './sessionDebugInfo';

const appInfo: NonNullable<SessionDebugInfoInput['appInfo']> = {
  appVersion: '0.42.1',
  buildChannel: 'stable',
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '26.6',
  homeDirectory: '/Users/someone',
  electronVersion: '39.1.0',
};

const input = (overrides: Partial<SessionDebugInfoInput> = {}): SessionDebugInfoInput => ({
  sessionId: '6751c0ffee1234567890abcd',
  model: 'claude-opus-5-5',
  engine: 'anthropic',
  appInfo,
  ...overrides,
});

describe('formatSessionDebugInfo', () => {
  it('prints one line per field, in a fixed order', () => {
    expect(formatSessionDebugInfo(input())).toBe(
      [
        'B4M Desktop debug info',
        'Session: 6751c0ffee1234567890abcd',
        'Engine: anthropic',
        'Model: claude-opus-5-5',
        'App: 0.42.1 (stable)',
        'Electron: 39.1.0',
        'OS: macOS 26.6 (arm64)',
      ].join('\n')
    );
  });

  it('names the canary channel and the other platforms', () => {
    const windows = formatSessionDebugInfo(
      input({
        appInfo: { ...appInfo, buildChannel: 'canary', platform: 'win32', arch: 'x64', osVersion: '10.0.26100' },
      })
    );
    expect(windows).toContain('App: 0.42.1 (canary)');
    expect(windows).toContain('OS: Windows 10.0.26100 (x64)');

    const linux = formatSessionDebugInfo(input({ appInfo: { ...appInfo, platform: 'linux', osVersion: '6.8.0' } }));
    expect(linux).toContain('OS: Linux 6.8.0 (arm64)');

    const other = formatSessionDebugInfo(input({ appInfo: { ...appInfo, platform: 'freebsd' } }));
    expect(other).toContain('OS: freebsd 26.6 (arm64)');
  });

  it('says unknown for what it could not find, rather than dropping the line', () => {
    const text = formatSessionDebugInfo(input({ engine: undefined, model: '', appInfo: null }));
    expect(text.split('\n')).toEqual([
      'B4M Desktop debug info',
      'Session: 6751c0ffee1234567890abcd',
      'Engine: unknown',
      'Model: unknown',
      'App: unknown',
      'Electron: unknown',
      'OS: unknown',
    ]);
  });

  it('prints the session engine and the model that ran, beside the selected one when they differ', () => {
    const text = formatSessionDebugInfo(input({ engine: 'codex', model: 'claude-opus-5-5', ranModel: 'gpt-5.5' }));
    expect(text).toContain('Engine: codex');
    expect(text).toContain('Model: gpt-5.5 (selected: claude-opus-5-5)');
    expect(text).not.toContain('Engine: anthropic');
  });

  it('prints one model when the one that ran is the selected one, or when none is selected', () => {
    expect(formatSessionDebugInfo(input({ ranModel: 'claude-opus-5-5' }))).toContain('Model: claude-opus-5-5\n');
    expect(formatSessionDebugInfo(input({ model: '', ranModel: 'gpt-5.5' }))).toContain('Model: gpt-5.5\n');
  });

  it('says unknown for an engine nothing names', () => {
    expect(formatSessionDebugInfo(input({ engine: undefined, ranModel: 'gpt-5.5' }))).toContain('Engine: unknown');
  });

  it('never prints the home folder', () => {
    const text = formatSessionDebugInfo(input({ engine: 'local-gguf', model: '/Users/someone/models/llama.gguf' }));
    expect(text).toContain('Model: ~/models/llama.gguf');
    expect(text).not.toContain('/Users/someone');
  });

  it('never prints a credential, even inside a title or branch', () => {
    const text = formatSessionDebugInfo(
      input({
        subSession: {
          ...subSession,
          title: 'Retry with Bearer abcdefgh12345678',
          branch: 'fix/token=ghp_notarealtoken123',
        },
      })
    );
    expect(text).toContain('Title: Retry with Bearer [redacted]');
    expect(text).toContain('Branch: fix/token=[redacted]');
    expect(text).not.toContain('ghp_notarealtoken123');
    expect(text).not.toContain('abcdefgh12345678');
  });

  it('scrubs opaque tokens in free-form text but keeps long identifiers intact', () => {
    const opaqueToken = 'Zq8xW3vN7pL2kR9tY4mB6cD1fG5hJ0sA8eU3iO7a';
    const longBranch = 'feat/desktop-agent-view-more-menu-copy-debug-info-from-panel';
    const longSessionId = 'sess-0123456789abcdef0123456789abcdef0123';
    const text = formatSessionDebugInfo(
      input({
        sessionId: longSessionId,
        subSession: {
          ...subSession,
          title: `Rotate ${opaqueToken} today`,
          lastOutcome: `failed with ${opaqueToken}`,
          branch: longBranch,
          parentChain: [longSessionId],
        },
      })
    );
    expect(text).not.toContain(opaqueToken);
    expect(text).toContain('Title: Rotate [redacted] today');
    expect(text).toContain('Last outcome: failed with [redacted]');
    expect(text).toContain(`Session: ${longSessionId}`);
    expect(text).toContain(`Branch: ${longBranch}`);
  });
});

const subSession: SubSessionDebugFacts = {
  title: 'Lake sync retry backoff',
  parentChain: ['6751a0ee0000000000000001', '6751c0ffee1234567890abcd'],
  state: 'working',
  status: 'processing',
  effort: 'high',
  approvalMode: 'ask',
  workingFolder: '/Users/someone/dev/repo/.claude/worktrees/agent-markdown-formatter-for-conversation-expo',
  branch: 'agent/markdown-formatter-for-conversation-expo',
  pr: 'https://github.com/owner/repo/pull/123',
  createdAt: '2026-12-12T09:14:03.000Z',
  updatedAt: '2026-12-12T09:31:47.000Z',
  messageCount: 38,
  usdCost: 0.4213,
};

describe('formatSessionDebugInfo with a sub-session', () => {
  it('adds its place, run settings and state between the session and the app lines', () => {
    expect(formatSessionDebugInfo(input({ model: 'claude-sonnet-5-5', subSession })).split('\n')).toEqual([
      'B4M Desktop debug info',
      'Session: 6751c0ffee1234567890abcd',
      'Title: Lake sync retry backoff',
      'Parent chain: 6751a0ee0000000000000001 (orchestrator) > 6751c0ffee1234567890abcd',
      'State: working (processing)',
      'Engine: anthropic',
      'Model: claude-sonnet-5-5',
      'Effort: high',
      'Approval mode: ask',
      'Working folder: ~/dev/repo/.claude/worktrees/agent-markdown-formatter-for-conversation-expo',
      'Branch: agent/markdown-formatter-for-conversation-expo',
      'PR: https://github.com/owner/repo/pull/123',
      'Host: local',
      'Created: 2026-12-12T09:14:03.000Z',
      'Updated: 2026-12-12T09:31:47.000Z',
      'Messages: 38',
      'Cost: $0.42',
      'Last outcome: none',
      'App: 0.42.1 (stable)',
      'Electron: 39.1.0',
      'OS: macOS 26.6 (arm64)',
    ]);
  });

  it('leaves the title out when none is given (Presenter mode) and fills the gaps', () => {
    const text = formatSessionDebugInfo(
      input({
        subSession: {
          parentChain: ['6751c0ffee1234567890abcd'],
          state: 'done',
          createdAt: '2026-12-12T09:14:03.000Z',
          updatedAt: '2026-12-12T09:31:47.000Z',
          host: 'devbox',
          lastOutcome: 'finished',
        },
      })
    );
    expect(text).not.toContain('Title:');
    expect(text).toContain('Parent chain: 6751c0ffee1234567890abcd');
    expect(text).toContain('State: done');
    expect(text).toContain('Effort: default');
    expect(text).toContain('Working folder: none');
    expect(text).toContain('Branch: none');
    expect(text).toContain('PR: none');
    expect(text).toContain('Host: devbox');
    expect(text).toContain('Messages: unknown');
    expect(text).toContain('Cost: unknown');
    expect(text).toContain('Last outcome: finished');
  });
});

describe('formatParentChainLine', () => {
  it('marks the root as the orchestrator only when there is a chain', () => {
    expect(formatParentChainLine(['a', 'b', 'c'])).toBe('a (orchestrator) > b > c');
    expect(formatParentChainLine(['a'])).toBe('a');
  });
});
