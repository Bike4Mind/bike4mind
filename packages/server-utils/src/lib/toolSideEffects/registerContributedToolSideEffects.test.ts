// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolSideEffects } from '@bike4mind/common';
import { premiumToolSideEffects } from '../../premium-generated/premiumToolSideEffects.generated';
import { mergeContributedToolSideEffects } from './mergeContributedToolSideEffects';

describe('contributed tool side effects', () => {
  it('no contributed entry is rejected (invalid value, conflict with core, or disagreement between packages)', () => {
    expect(mergeContributedToolSideEffects(premiumToolSideEffects).rejected).toEqual([]);
  });
});

describe('registerContributedToolSideEffects side-effect import', () => {
  const logger = { warn: vi.fn(), error: vi.fn() };

  const registerWith = async (generated: readonly Readonly<Record<string, ToolSideEffects>>[]) => {
    vi.resetModules();
    logger.warn.mockReset();
    logger.error.mockReset();
    vi.doMock('../../premium-generated/premiumToolSideEffects.generated', () => ({
      premiumToolSideEffects: generated,
    }));
    vi.doMock('@bike4mind/observability', () => ({ Logger: logger }));
    await import('./registerContributedToolSideEffects');
    return import('@bike4mind/common');
  };

  afterEach(() => {
    vi.doUnmock('../../premium-generated/premiumToolSideEffects.generated');
    vi.doUnmock('@bike4mind/observability');
  });

  it('lets a contributed local tool group run without approval and logs nothing', async () => {
    const group = ['fixture_a', 'fixture_b', 'fixture_c', 'fixture_d', 'fixture_e'];
    const common = await registerWith([Object.fromEntries(group.map(name => [name, 'local' as const]))]);
    for (const name of group) expect(common.classifyToolPermission(name, [], []), name).toBe('allowed');
    expect(common.classifyToolPermission('fixture_unlisted', [], [])).toBe('needs_approval');
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('registers an empty contribution without logging', async () => {
    const common = await registerWith([]);
    expect(common.classifyToolPermission('fixture_a', [], [])).toBe('needs_approval');
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('warns when a contribution repeats a core classification', async () => {
    const common = await registerWith([{ web_search: 'none', fixture_a: 'local' }]);
    expect(common.classifyToolPermission('fixture_a', [], [])).toBe('allowed');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('repeat a core classification'), {
      keys: ['web_search'],
    });
  });
});
