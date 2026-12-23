import { describe, expect, it, vi } from 'vitest';
import { SLACK_ASSISTANT_READ_TOOL_NAMES, type SlackAssistantBackend } from '@bike4mind/common';
import { resolveRunSlackAssistant, withSlackAssistantTools } from './agentExecutor.slackAssistant';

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

describe('withSlackAssistantTools', () => {
  it('adds the read tools once when a backend resolved', () => {
    const names = withSlackAssistantTools(['web_search', 'find_user'], backend);
    expect([...names].sort()).toEqual(['web_search', ...SLACK_ASSISTANT_READ_TOOL_NAMES].sort());
  });

  it('leaves the toolbelt alone without one', () => {
    expect(withSlackAssistantTools(['web_search'], null)).toEqual(['web_search']);
  });
});
