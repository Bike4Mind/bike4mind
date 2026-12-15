import { describe, it, expect, vi } from 'vitest';
import { resolveToolbeltProfile, DEFAULT_TOOLBELT_ROLE, type ToolbeltProfile } from '@bike4mind/agents';

const fixture = vi.hoisted(() => (role: string): ToolbeltProfile => ({
  role,
  description: 'fixture',
  enabledToolNames: ['web_search'],
  maxIterations: 3,
  maxTotalTokens: 1_000,
  temperature: 0,
  codeExecute: false,
}));

vi.mock('../premium-generated/premiumAgentExtensions.generated', () => ({
  premiumAgentExtensions: [
    {
      toolbelts: [fixture('fixture-role')],
      toolbeltAdditions: [{ role: 'fixture-role', toolNames: ['web_fetch'] }],
    },
  ],
}));

import { registerContributedToolbelts } from './contributedToolbelts';

describe('contributed toolbelts', () => {
  it('registers the generated contributions on load', () => {
    expect(resolveToolbeltProfile('fixture-role').role).toBe('fixture-role');
  });

  it('warns about a contribution that reuses a taken role and keeps the original', () => {
    const logger = { warn: vi.fn() };
    registerContributedToolbelts([{ toolbelts: [{ ...fixture(DEFAULT_TOOLBELT_ROLE), maxIterations: 99 }] }], logger);

    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { roles: [DEFAULT_TOOLBELT_ROLE] });
    expect(resolveToolbeltProfile(DEFAULT_TOOLBELT_ROLE).maxIterations).not.toBe(99);
  });

  it('warns about malformed contributions separately from a taken role, without throwing', () => {
    const logger = { warn: vi.fn() };
    registerContributedToolbelts(
      [
        null as never,
        { toolbelts: [fixture(''), { ...fixture('no-tools'), enabledToolNames: undefined as never }] },
        { toolbelts: 'not-a-list' as never },
      ],
      logger
    );

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('Dropped malformed contributed toolbelts', { count: 3 });
    expect(resolveToolbeltProfile('no-tools').role).toBe(DEFAULT_TOOLBELT_ROLE);
  });

  it('applies an addition that targets a role contributed in the same batch', () => {
    expect(resolveToolbeltProfile('fixture-role').enabledToolNames).toEqual(['web_search', 'web_fetch']);
  });

  it('warns about additions for unknown roles separately from malformed ones', () => {
    const logger = { warn: vi.fn() };
    registerContributedToolbelts(
      [
        { toolbeltAdditions: [{ role: 'no-such-role', toolNames: ['web_fetch'] }] },
        { toolbeltAdditions: [null as never, { role: 'fixture-role', toolNames: [] }] },
      ],
      logger
    );

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith('Dropped toolbelt additions for unknown roles', {
      roles: ['no-such-role'],
    });
    expect(logger.warn).toHaveBeenCalledWith('Dropped malformed toolbelt additions', { count: 2 });
    expect(resolveToolbeltProfile('no-such-role').enabledToolNames).toEqual(
      resolveToolbeltProfile(DEFAULT_TOOLBELT_ROLE).enabledToolNames
    );
  });
});
