import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => (event: unknown, context: unknown) =>
    fn(event, context, h.logger),
}));

const h = vi.hoisted(() => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), updateMetadata: vi.fn() },
  getSettingsByNames: vi.fn(),
  emitModalGenerationMetrics: vi.fn(),
  upsertGenerated: vi.fn(),
  findExisting: vi.fn(async () => null),
  findWorkspace: vi.fn(),
  writeReleaseNotes: vi.fn(),
  triageReleaseNotes: vi.fn(),
  createCompleter: vi.fn(),
  fetch: vi.fn(),
  acquireFailure: undefined as unknown,
  retryable: vi.fn(),
  config: { STAGE: 'test', SECRET_ENCRYPTION_KEY: 'a'.repeat(64) } as Record<string, string | undefined>,
}));
// Real encryptToken/decryptToken run against this key.
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: new Proxy({}, { get: (_, key: string) => h.config[key] }),
}));
vi.mock('@bike4mind/utils', () => ({ getSettingsByNames: h.getSettingsByNames }));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  releaseNoteRepository: { upsertGenerated: h.upsertGenerated, findOne: h.findExisting },
  slackDevWorkspaceRepository: { findBySlackTeamIdWithToken: h.findWorkspace },
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  emitModalGenerationMetrics: h.emitModalGenerationMetrics,
}));
vi.mock('./releaseNotes/generate', () => ({
  triageReleaseNotes: h.triageReleaseNotes,
  writeReleaseNotes: h.writeReleaseNotes,
  createReleaseNotesCompleter: h.createCompleter,
}));
vi.mock('./releaseNotes/accounting', () => ({
  RELEASE_NOTES_BUDGET_MS: 240_000,
  ReleaseNotesRun: {
    acquire: async (_payload: unknown, config: { enabled?: boolean }) => {
      if (h.acquireFailure) throw h.acquireFailure;
      return config?.enabled
        ? {
            config,
            completed: false,
            result: undefined,
            saveFinal: vi.fn(),
            shouldAnnounce: async () => true,
            announced: async () => {},
            complete: async () => {},
            retryable: h.retryable,
          }
        : null;
    },
  },
}));
vi.mock('./whatsNewHighlights', () => ({ runHighlightsJob: vi.fn() }));
vi.stubGlobal('fetch', h.fetch);

import { dispatch } from './whatsNewJob';
import { encryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
import { configureSecretsAtRest } from '@bike4mind/utils/security';

const logger = h.logger;
const run = (...bodies: string[]) =>
  dispatch(
    { Records: bodies.map((body, i) => ({ body, messageId: `m${i}` })) } as never,
    { getRemainingTimeInMillis: () => 300_000 } as never
  );

const validPayload = {
  kind: 'release-notes',
  schemaVersion: 1,
  releaseTag: 'v1.2.3.4',
  releaseUrl: 'https://example.com/releases/v1.2.3.4',
  previousTag: 'v1.2.3.3',
  deployedSha: 'abc123',
  deployedAt: '2026-01-01T00:00:00Z',
  prs: [{ number: 1, title: 'feat: thing', labels: [], excerpt: 'desc' }],
};

const usage = { inputTokens: 1000, outputTokens: 500 };
const draft = (headline = 'Faster search') => ({
  draft: {
    headline,
    summary: 'Search is quicker.',
    items: [{ category: 'improved', text: 'Search is faster', importance: 1, sourcePrs: [1] }],
  },
  usage,
});
const enabledConfig = { enabled: true, denylist: ['acme'], slackTeamId: 'T1', slackChannelId: 'C1' };
const metricNames = () =>
  h.emitModalGenerationMetrics.mock.calls.flatMap(([ms]) => ms.map((m: { name: string }) => m.name));
const slackPosts = () => h.fetch.mock.calls.filter(([url]) => String(url).includes('chat.postMessage'));

const setConfig = (value: unknown) =>
  h.getSettingsByNames.mockResolvedValue({ releaseNotesConfig: value === null ? null : JSON.stringify(value) });

describe('releaseNotes queue handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.acquireFailure = undefined;
    setConfig({ enabled: false });
    h.createCompleter.mockResolvedValue({ complete: vi.fn(), modelId: 'gpt-4o-mini' });
    h.triageReleaseNotes.mockResolvedValue({ notes: new Map([[1, 'Search is faster']]), omitted: [], usage });
    h.writeReleaseNotes.mockResolvedValue(draft());
    h.upsertGenerated.mockImplementation(async (note: unknown) => ({ note, preserved: false }));
    h.config.SECRET_ENCRYPTION_KEY = 'a'.repeat(64);
    configureSecretsAtRest('a'.repeat(64));
    h.findWorkspace.mockResolvedValue({ slackBotToken: 'xoxb-test' });
    h.fetch.mockResolvedValue({ json: async () => ({ ok: true }) });
  });

  it('acks and drops a legacy whatsNewGeneration payload with a warning and metric', async () => {
    await expect(run(JSON.stringify({ generatedDate: '2026-01-01', releases: [] }))).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('legacy'), expect.anything());
    expect(h.emitModalGenerationMetrics).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'LegacyPayloadDropped', value: 1 }),
    ]);
    expect(h.getSettingsByNames).not.toHaveBeenCalled();
  });

  it('throws on a malformed payload so it lands in the DLQ', async () => {
    await expect(run(JSON.stringify({ kind: 'release-notes', releaseTag: 'v1' }))).rejects.toThrow(
      /invalid job payload/
    );
  });

  it.each(['http://example.com/r', 'https://example.com/r|spoof', 'https://example.com/<!channel>'])(
    'rejects a release URL that could break the Slack link: %s',
    async releaseUrl => {
      await expect(run(JSON.stringify({ ...validPayload, releaseUrl }))).rejects.toThrow(/invalid job payload/);
    }
  );

  it('throws on a body that is not JSON', async () => {
    await expect(run('not json')).rejects.toThrow(SyntaxError);
  });

  it('is a logged no-op when the setting is disabled', async () => {
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('disabled'));
  });

  it('is a no-op when the setting has never been saved', async () => {
    setConfig(null);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('disabled'));
    expect(h.createCompleter).not.toHaveBeenCalled();
    expect(h.upsertGenerated).not.toHaveBeenCalled();
  });

  it('stores the note, announces it in Slack and emits success metrics', async () => {
    setConfig(enabledConfig);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();

    expect(h.upsertGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ releaseTag: 'v1.2.3.4', status: 'scheduled', headline: 'Faster search' })
    );
    const posts = slackPosts();
    expect(posts).toHaveLength(1);
    const body = JSON.parse(posts[0][1].body);
    expect(body.channel).toBe('C1');
    expect(body.text).toContain('Goes live in');
    expect(body.text).toContain('Search is faster');
    expect(metricNames()).toEqual(
      expect.arrayContaining(['Success', 'Duration', 'InputTokens', 'OutputTokens', 'EstimatedCost'])
    );
    const cost = h.emitModalGenerationMetrics.mock.calls
      .flatMap(([ms]) => ms)
      .find((m: { name: string }) => m.name === 'EstimatedCost');
    expect(cost.value).toBeGreaterThan(0);
    expect(cost.value).toBeLessThan(0.05);
  });

  it('keeps a human-edited note and skips the announcement', async () => {
    setConfig(enabledConfig);
    h.upsertGenerated.mockImplementation(async (note: object) => ({
      note: { ...note, headline: 'Edited' },
      preserved: true,
    }));
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(slackPosts()).toHaveLength(0);
    expect(metricNames()).toContain('Success');
  });

  it('still acks when Slack fails, since the note is already stored', async () => {
    setConfig(enabledConfig);
    h.fetch.mockRejectedValue(new Error('network down'));
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.upsertGenerated).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Slack announcement failed'), expect.anything());
  });

  it('sends the decrypted bot token when the stored value is ciphertext', async () => {
    setConfig(enabledConfig);
    const stored = encryptToken('xoxb-plain')!;
    expect(stored).not.toContain('xoxb-plain');
    h.findWorkspace.mockResolvedValue({ slackBotToken: stored });
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(slackPosts()).toHaveLength(1);
    expect(slackPosts()[0][1].headers.Authorization).toBe('Bearer xoxb-plain');
  });

  it('still sends a legacy plaintext bot token unchanged', async () => {
    setConfig(enabledConfig);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(slackPosts()[0][1].headers.Authorization).toBe('Bearer xoxb-test');
  });

  it('skips the post and logs no token value when the stored token cannot be decrypted', async () => {
    setConfig(enabledConfig);
    h.config.SECRET_ENCRYPTION_KEY = 'b'.repeat(64);
    configureSecretsAtRest('b'.repeat(64));
    const stored = encryptToken('xoxb-plain')!;
    h.config.SECRET_ENCRYPTION_KEY = 'a'.repeat(64);
    configureSecretsAtRest('a'.repeat(64));
    h.findWorkspace.mockResolvedValue({ slackBotToken: stored });
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(slackPosts()).toHaveLength(0);
    expect(h.upsertGenerated).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Slack announcement failed'),
      expect.objectContaining({ error: expect.stringMatching(/Token decryption failed/) })
    );
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).not.toContain(stored);
    expect(logged).not.toContain('xoxb-plain');
  });

  it('does not post when no Slack target is configured', async () => {
    setConfig({ enabled: true });
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.upsertGenerated).toHaveBeenCalledTimes(1);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('rewrites once when the headline hits the denylist, feeding the reason back', async () => {
    setConfig(enabledConfig);
    h.writeReleaseNotes.mockResolvedValueOnce(draft('Built for Acme')).mockResolvedValueOnce(draft());
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.writeReleaseNotes).toHaveBeenCalledTimes(2);
    expect(h.writeReleaseNotes.mock.calls[1][3].editorialFeedback).toEqual([expect.stringContaining('acme')]);
    expect(h.triageReleaseNotes).toHaveBeenCalledTimes(1);
    expect(h.triageReleaseNotes).toHaveBeenCalledWith(validPayload.prs, expect.any(Function), { logger });
    expect(h.upsertGenerated).toHaveBeenCalledWith(expect.objectContaining({ headline: 'Faster search' }));
  });

  it('builds the headline from the items when the rewrite still hits the denylist', async () => {
    setConfig(enabledConfig);
    h.writeReleaseNotes.mockResolvedValue(draft('Built for Acme'));
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.writeReleaseNotes).toHaveBeenCalledTimes(2);
    expect(h.upsertGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ headline: 'Search is faster', summary: '', status: 'scheduled' })
    );
    const { text } = JSON.parse(slackPosts()[0][1].body);
    expect(text).toContain('Goes live in');
    expect(text).not.toMatch(/acme/i);
    expect(metricNames()).not.toContain('Failure');
  });

  it('stores the note hidden for review when no item survives the denylist either', async () => {
    setConfig(enabledConfig);
    const blocked = draft('Built for Acme');
    blocked.draft.items = [{ category: 'improved', text: 'Exports for Acme', importance: 1, sourcePrs: [1] }];
    h.writeReleaseNotes.mockResolvedValue(blocked);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.upsertGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ headline: '', summary: '', items: [], status: 'hidden' })
    );
    const { text } = JSON.parse(slackPosts()[0][1].body);
    expect(text).toContain('admin Release Notes tab');
    expect(text).not.toMatch(/acme/i);
    expect(metricNames()).toContain('Success');
    expect(metricNames()).not.toContain('Failure');
  });

  it('rewrites once when the headline is generic, feeding the reason back', async () => {
    setConfig(enabledConfig);
    h.writeReleaseNotes
      .mockResolvedValueOnce(draft('Exciting New Features and Important Fixes in Your AI Workspace'))
      .mockResolvedValueOnce(draft());
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.writeReleaseNotes).toHaveBeenCalledTimes(2);
    expect(h.writeReleaseNotes.mock.calls[1][3].editorialFeedback).toEqual(
      expect.arrayContaining([expect.stringContaining('Exciting'), expect.stringContaining('most important change')])
    );
    expect(h.upsertGenerated).toHaveBeenCalledWith(expect.objectContaining({ headline: 'Faster search' }));
  });

  it('stores the note with the top item as headline when the rewrite is still generic', async () => {
    setConfig(enabledConfig);
    h.writeReleaseNotes.mockResolvedValue(draft('Exciting Updates and Fixes in Your AI Workspace'));
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.writeReleaseNotes).toHaveBeenCalledTimes(2);
    expect(h.upsertGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ headline: 'Search is faster', status: 'scheduled' })
    );
    expect(metricNames()).not.toContain('Failure');
  });

  it('rebuilds the rewrite from its items when the rewrite and the earlier draft both hit the denylist', async () => {
    setConfig({ ...enabledConfig, denylist: ['acme', 'globex'] });
    const rewrite = draft('Built for Globex');
    rewrite.draft.items = [{ category: 'new', text: 'Exports are quicker', importance: 1, sourcePrs: [1] }];
    h.writeReleaseNotes.mockResolvedValueOnce(draft('Built for Acme')).mockResolvedValueOnce(rewrite);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.upsertGenerated).toHaveBeenCalledTimes(1);
    expect(h.upsertGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ headline: 'Exports are quicker', status: 'scheduled' })
    );
  });

  it('keeps the earlier generic draft when the rewrite introduces a denylist hit', async () => {
    setConfig(enabledConfig);
    h.writeReleaseNotes
      .mockResolvedValueOnce(draft('Exciting New Features and Fixes in Your AI Workspace'))
      .mockResolvedValueOnce(draft('Built for Acme'));
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    expect(h.writeReleaseNotes).toHaveBeenCalledTimes(2);
    expect(h.upsertGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ headline: 'Search is faster', status: 'scheduled' })
    );
    expect(metricNames()).not.toContain('Failure');
  });

  it('escapes Slack control characters in generated copy', async () => {
    setConfig(enabledConfig);
    // In an item, because a "!" in the headline is rejected as generic copy before Slack sees it.
    const injected = draft();
    injected.draft.items[0].text = 'Hi <!channel> & <https://evil.example|click>';
    h.writeReleaseNotes.mockResolvedValue(injected);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    const { text } = JSON.parse(slackPosts()[0][1].body);
    expect(text).toContain('Hi &lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;');
    expect(text).not.toContain('<!channel>');
  });

  it('names the PRs triage could not classify in the Slack post', async () => {
    setConfig(enabledConfig);
    h.triageReleaseNotes.mockResolvedValue({ notes: new Map([[1, 'Search is faster']]), omitted: [5788, 5806], usage });
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    const { text } = JSON.parse(slackPosts()[0][1].body);
    expect(text).toContain('Triage could not classify PRs #5788, #5806');
  });

  it('says nothing about omitted PRs when triage classified every PR', async () => {
    setConfig(enabledConfig);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    const { text } = JSON.parse(slackPosts()[0][1].body);
    expect(text).not.toContain('could not classify');
  });

  it('escapes Slack control characters in the headline', async () => {
    setConfig(enabledConfig);
    h.writeReleaseNotes.mockResolvedValue(draft('Search for <@U1> & <https://evil.example|x>'));
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    const { text } = JSON.parse(slackPosts()[0][1].body);
    expect(text).toContain('*Search for &lt;@U1&gt; &amp; &lt;https://evil.example|x&gt;*');
    expect(text).not.toContain('<@U1>');
  });

  it('leaves the headline and summary out of the Slack post for a hidden note', async () => {
    setConfig(enabledConfig);
    const hidden = draft();
    hidden.draft.items = [{ category: 'improved', text: 'Built for Acme', importance: 1, sourcePrs: [1] }];
    h.writeReleaseNotes.mockResolvedValue(hidden);
    await expect(run(JSON.stringify(validPayload))).resolves.toBeUndefined();
    const { text } = JSON.parse(slackPosts()[0][1].body);
    expect(text).toContain('No customer-facing changes');
    expect(text).not.toContain('Faster search');
    expect(text).not.toContain('Search is quicker.');
  });

  it('passes the owned execution boundary into the completer', async () => {
    setConfig(enabledConfig);
    await run(JSON.stringify(validPayload));
    expect(h.createCompleter.mock.calls[0][2]).toMatchObject({
      config: expect.objectContaining({ enabled: true }),
      saveFinal: expect.any(Function),
      complete: expect.any(Function),
    });
  });

  it.each(['execution_in_progress', 'execution_identity_conflict', 'manual_recovery_required'])(
    'emits Failure when acquisition fails with %s without compensating an unowned run',
    async reason => {
      const { PlatformCompletionAccountingError } = await import('@bike4mind/services');
      setConfig(enabledConfig);
      h.acquireFailure = new PlatformCompletionAccountingError(reason);
      await expect(run(JSON.stringify(validPayload))).rejects.toBe(h.acquireFailure);
      expect(h.retryable).not.toHaveBeenCalled();
      expect(h.emitModalGenerationMetrics).toHaveBeenCalledWith([
        expect.objectContaining({ name: 'Failure', dimensions: expect.objectContaining({ errorType: reason }) }),
      ]);
    }
  );

  it('emits a failure metric and rethrows when generation fails', async () => {
    setConfig(enabledConfig);
    h.writeReleaseNotes.mockRejectedValue(new Error('LLM down'));
    await expect(run(JSON.stringify(validPayload))).rejects.toThrow('LLM down');
    expect(metricNames()).toEqual(['Failure']);
    expect(h.fetch).not.toHaveBeenCalled();
  });
});
