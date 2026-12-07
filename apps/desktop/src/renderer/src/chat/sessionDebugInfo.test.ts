import { describe, expect, it } from 'vitest';
import { formatSessionDebugInfo, type SessionDebugInfoInput } from './sessionDebugInfo';

const appInfo: NonNullable<SessionDebugInfoInput['appInfo']> = {
  appVersion: '0.42.1',
  buildChannel: 'stable',
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '26.6',
  homeDirectory: '/Users/someone',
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
        'App: 0.42.1 (stable)',
        'Engine: anthropic',
        'Model: claude-opus-5-5',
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
      'App: unknown',
      'Engine: unknown',
      'Model: unknown',
      'OS: unknown',
    ]);
  });

  it('never prints the home folder', () => {
    const text = formatSessionDebugInfo(input({ engine: 'local-gguf', model: '/Users/someone/models/llama.gguf' }));
    expect(text).toContain('Model: ~/models/llama.gguf');
    expect(text).not.toContain('/Users/someone');
  });
});
