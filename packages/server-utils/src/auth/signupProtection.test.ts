import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';
import { postMessageToSlackWithOutcome } from '../integrations/slack/slack';
import { emitMetrics } from '../utils/cloudwatch';
import { signupProtection } from './signupProtection';

vi.mock('@bike4mind/database/models/auth/SignupProtectionModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    signupProtectionRepository: root.signupProtectionRepository,
  };
});
vi.mock('@bike4mind/database', () => ({ signupProtectionRepository: {} }));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('../utils/cloudwatch', () => ({ emitMetrics: vi.fn() }));
vi.mock('../integrations/slack/slack', () => ({ postMessageToSlackWithOutcome: vi.fn() }));

const review = {
  domain: '<example.net>',
  status: 'held_pending_review' as const,
  reason: 'burst & <review>',
  triggeredAt: new Date(),
  cohortUserIds: [],
  sampleEmails: ['<person>@example.net', 'other&person@example.net'],
  signupCount: 5,
};

describe('signup protection alerts', () => {
  beforeEach(() => {
    vi.mocked(postMessageToSlackWithOutcome).mockReset().mockResolvedValue('sent');
    vi.restoreAllMocks();
    vi.spyOn(Logger.globalInstance, 'error').mockImplementation(() => undefined);
  });

  it('escapes Slack markup in the domain, reason, and sample emails', async () => {
    await signupProtection.notifyHold!(review);

    expect(postMessageToSlackWithOutcome).toHaveBeenCalledWith(
      expect.stringContaining(
        'Signup domain held: &lt;example.net&gt;\n' +
          '5 verified signups. burst &amp; &lt;review&gt;\n' +
          'Samples: &lt;person&gt;@example.net, other&amp;person@example.net\n'
      ),
      'SlackSecurityAlertsWebhookUrl',
      { timeoutMs: 3000 }
    );
  });

  it('logs nothing extra when security alerts are turned off', async () => {
    vi.mocked(postMessageToSlackWithOutcome).mockResolvedValue('unconfigured');
    await signupProtection.notifyHold!(review);
    expect(Logger.globalInstance.error).not.toHaveBeenCalled();
  });

  it('logs the held domain when delivery fails', async () => {
    vi.mocked(postMessageToSlackWithOutcome).mockResolvedValue('failed');
    await signupProtection.notifyHold!(review);
    expect(Logger.globalInstance.error).toHaveBeenCalledWith('Signup domain hold alert was not delivered', {
      domain: '<example.net>',
    });
  });
});

describe('disposable refusal metric', () => {
  it('emits one SignupRefusals datum per source, dimensioned by stage and source', async () => {
    await signupProtection.recordDisposableRefusal!({ domain: 'burner.test', sources: ['curated', 'tompec'] });

    expect(emitMetrics).toHaveBeenCalledExactlyOnceWith('Lumina5/DisposableDomains', [
      { name: 'SignupRefusals', value: 1, dimensions: { Stage: 'test', Source: 'curated' }, unit: 'Count' },
      { name: 'SignupRefusals', value: 1, dimensions: { Stage: 'test', Source: 'tompec' }, unit: 'Count' },
    ]);
  });
});
