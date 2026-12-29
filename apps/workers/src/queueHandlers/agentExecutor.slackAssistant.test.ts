import { describe, expect, it, vi } from 'vitest';
import { SLACK_ASSISTANT_READ_TOOL_NAMES, type SlackAssistantBackend } from '@bike4mind/common';
import type { ResolvedOrchestrationProfile } from '@bike4mind/agents';
import { resolveInvocationEnabledTools, toolbeltIsDefaultSelection } from './agentExecutor.orchestrationProfile';
import {
  resolveRunSlackAssistant,
  withSlackAssistantEligibility,
  withoutUnbackedSlackTools,
} from './agentExecutor.slackAssistant';

const backend = {} as SlackAssistantBackend;
const logger = { warn: vi.fn() } as unknown as Parameters<typeof resolveRunSlackAssistant>[0]['logger'];

describe('resolveRunSlackAssistant', () => {
  it("passes the run's own auth origin, so a key-started run is never treated as a session", async () => {
    const resolve = vi.fn(async () => null);
    await resolveRunSlackAssistant({
      execution: { userId: 'u1', apiKeyId: 'k1' },
      slackUserId: 'U1',
      userIntegrationsDisabled: false,
      logger,
      resolve,
    });
    expect(resolve).toHaveBeenCalledWith({ userId: 'u1', authOrigin: 'apiKey', slackUserId: 'U1' });
  });

  it('costs the tools, not the run, when the lookup fails', async () => {
    const resolve = vi.fn(async () => {
      throw new Error('db down');
    });
    await expect(
      resolveRunSlackAssistant({
        execution: { userId: 'u1', authOrigin: 'session' },
        slackUserId: 'U1',
        userIntegrationsDisabled: false,
        logger,
        resolve,
      })
    ).resolves.toBeNull();
  });
});

describe('resolveRunSlackAssistant on an isolated run', () => {
  it('gives a run with user integrations off no Slack, without a lookup', async () => {
    const resolve = vi.fn(async () => backend);
    const result = await resolveRunSlackAssistant({
      execution: { userId: 'u1', authOrigin: 'session' },
      slackUserId: 'U1',
      userIntegrationsDisabled: true,
      logger,
      resolve,
    });
    expect(result).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });
});

/** The worker's belt chain for a new run: resolve the profile's belt, then the Slack eligibility step. */
function newRunBelt(profile: ResolvedOrchestrationProfile, payloadEnabledTools?: string[], payloadIsAmbient?: boolean) {
  const belt = resolveInvocationEnabledTools({
    isNewExecution: true,
    persistedEnabledTools: undefined,
    persistedProfileDeniedTools: undefined,
    payloadEnabledTools,
    payloadIsAmbient,
    profile,
    hasApprover: true,
  });
  return withSlackAssistantEligibility(belt, {
    beltIsDefault: toolbeltIsDefaultSelection(payloadEnabledTools, profile, payloadIsAmbient),
    deniedTools: profile.deniedTools,
  });
}

describe('withSlackAssistantEligibility', () => {
  const defaultProfile: ResolvedOrchestrationProfile = {
    id: 'synthetic:default-orchestration',
    name: 'Default agent',
    allowedTools: ['web_search'],
    deniedTools: [],
    maxIterations: { quick: 3, medium: 10, very_thorough: 20 },
    defaultThoroughness: 'medium',
    isSynthetic: true,
  };
  const restrictedProfile: ResolvedOrchestrationProfile = {
    ...defaultProfile,
    id: 'agent-with-whitelist',
    name: 'Restricted agent',
    allowedTools: ['file_read'],
    isSynthetic: false,
    allowedToolsFromDefaults: false,
  };

  it('adds the read tools to the default profile belt', () => {
    expect([...newRunBelt(defaultProfile)].sort()).toEqual(['web_search', ...SLACK_ASSISTANT_READ_TOOL_NAMES].sort());
  });

  it("keeps a restricted profile's explicit tool list exactly as chosen", () => {
    expect(newRunBelt(restrictedProfile)).toEqual(['file_read']);
  });

  it('keeps an exclusive profile toolset exactly as chosen', () => {
    expect(newRunBelt({ ...defaultProfile, toolsetIsExclusive: true })).toEqual(['web_search']);
  });

  it('keeps a pinned payload selection exactly as chosen', () => {
    expect(newRunBelt(defaultProfile, ['file_read'])).toEqual(['file_read']);
  });

  it('adds them beside ambient picks on the default profile', () => {
    expect(newRunBelt(defaultProfile, ['file_read'], true)).toEqual(
      expect.arrayContaining(['file_read', 'web_search', ...SLACK_ASSISTANT_READ_TOOL_NAMES])
    );
  });

  it('leaves out a read tool the profile denies', () => {
    const belt = newRunBelt({ ...defaultProfile, deniedTools: ['read_thread'] });
    expect(belt).not.toContain('read_thread');
    expect(belt).toContain('search_messages');
  });
});

describe('withoutUnbackedSlackTools', () => {
  it('keeps the belt as resolved when a backend resolved', () => {
    expect(withoutUnbackedSlackTools(['web_search', 'find_user'], backend)).toEqual(['web_search', 'find_user']);
  });

  it('drops the read tools without one, even from a pinned selection', () => {
    expect(withoutUnbackedSlackTools(['web_search', 'find_user', 'read_thread'], null)).toEqual(['web_search']);
  });
});
