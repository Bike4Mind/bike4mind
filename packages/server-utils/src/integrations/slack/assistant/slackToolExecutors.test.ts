import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findById, createAuditLog, loadSlackUserLink, search, history, replies, WebClient, takeFromCallBudget } =
  vi.hoisted(() => {
    const search = vi.fn();
    const history = vi.fn();
    const replies = vi.fn();
    return {
      findById: vi.fn(),
      createAuditLog: vi.fn(),
      loadSlackUserLink: vi.fn(),
      search,
      history,
      replies,
      // A plain function: the client is constructed with `new`.
      WebClient: vi.fn(function () {
        return { search: { messages: search }, conversations: { history, replies } };
      }),
      takeFromCallBudget: vi.fn(),
    };
  });
vi.mock('@bike4mind/database', () => ({
  userRepository: { findById },
  toolExecutionLogRepository: { create: createAuditLog },
  adminSettingsRepository: {},
  apiKeyRepository: {},
}));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: { takeFromCallBudget } }));
vi.mock('./slackUserLink', () => ({ loadSlackUserLink }));
vi.mock('../../../security/tokenEncryption', () => ({ decryptToken: (value: string | null) => value }));
vi.mock('@slack/web-api', () => ({ WebClient }));

const { buildSlackToolExecutors } = await import('./slackToolExecutors');
const { executeToolWithLogging } = await import('../../../cli/toolsHandler.shared');

const SECRET = 'launch codename heron';
const logger = { info: vi.fn(), error: vi.fn() };

const callSearch = (query = 'launch', userId = 'u1') =>
  executeToolWithLogging(
    { toolName: 'search_messages', input: { query } },
    { userId, logger, executors: buildSlackToolExecutors(logger) }
  );

const connect = (token = 'xoxp-u1') =>
  loadSlackUserLink.mockResolvedValue({
    status: 'connected',
    workspaceName: 'Acme',
    encryptedUserToken: token,
    installation: { slackAppId: 'A1', slackTeamId: 'T1', appHome: 'own' },
  });

/** Everything the server wrote during a call: log lines and the audit row. */
const written = () => JSON.stringify([logger.info.mock.calls, logger.error.mock.calls, createAuditLog.mock.calls]);

describe('buildSlackToolExecutors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createAuditLog.mockResolvedValue({});
    findById.mockResolvedValue({ slackSettings: { slackUserId: 'U1' } });
    takeFromCallBudget.mockResolvedValue({ granted: true });
    search.mockResolvedValue({
      ok: true,
      messages: {
        total: 1,
        matches: [{ ts: '1712345678.123456', text: SECRET, user: 'U2', channel: { id: 'C1', name: 'eng' } }],
      },
    });
    connect();
  });

  it("reads Slack with the calling user's own token", async () => {
    const result = await callSearch();

    expect(result.success).toBe(true);
    expect(result.content).toContain(SECRET);
    expect(findById).toHaveBeenCalledWith('u1');
    expect(loadSlackUserLink).toHaveBeenCalledWith('u1');
    expect(WebClient).toHaveBeenCalledExactlyOnceWith('xoxp-u1', expect.anything());
  });

  it("draws on the workspace's shared call budget and makes no call once it refuses", async () => {
    takeFromCallBudget.mockResolvedValue({ granted: false, paused: false, retryAt: new Date() });

    const result = await callSearch();

    expect(takeFromCallBudget).toHaveBeenCalledWith(
      'slack-call-budget:A1:T1:search',
      expect.objectContaining({ lane: 'assistant' }),
      undefined
    );
    expect(search).not.toHaveBeenCalled();
    expect(result.content).not.toContain(SECRET);
  });

  it.each([
    ['read_message', 'history'],
    ['read_thread', 'replies'],
  ])('counts %s in the %s budget and answers its refusal in plain words', async (toolName, method) => {
    takeFromCallBudget.mockResolvedValue({ granted: false, paused: false, retryAt: new Date() });

    const result = await executeToolWithLogging(
      { toolName, input: { permalink: 'https://a.slack.com/archives/C1AB/p1712345678123456' } },
      { userId: 'u1', logger, executors: buildSlackToolExecutors(logger) }
    );

    expect(takeFromCallBudget).toHaveBeenCalledExactlyOnceWith(
      `slack-call-budget:A1:T1:${method}`,
      expect.objectContaining({ lane: 'assistant' }),
      undefined
    );
    expect(history).not.toHaveBeenCalled();
    expect(replies).not.toHaveBeenCalled();
    expect(result.content).toBe('Slack is limiting requests right now. Try again in a minute.');
  });

  it.each([
    ['no Slack link', () => findById.mockResolvedValue({ slackSettings: {} })],
    ['no user record', () => findById.mockResolvedValue(null)],
    ['a link that needs reconnecting', () => loadSlackUserLink.mockResolvedValue({ status: 'needs_reconnect' })],
  ])('answers "not connected" for a caller with %s and uses no credential', async (_case, arrange) => {
    arrange();

    const result = await callSearch();

    expect(result.content).toContain('Slack is not connected');
    expect(WebClient).not.toHaveBeenCalled();
  });

  it('writes no Slack content, search text or token to the logs or the audit row', async () => {
    await callSearch('private query words');

    expect(createAuditLog).toHaveBeenCalledOnce();
    expect(written()).not.toMatch(/heron|private query words|xoxp/);
  });

  it('keeps an unexpected failure that quotes Slack content out of the response, logs and audit row', async () => {
    loadSlackUserLink.mockRejectedValue(new Error(`boom while handling "${SECRET}" with xoxp-u1`));

    const result = await callSearch();

    expect(result.success).toBe(false);
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'The Slack request failed unexpectedly. Try again shortly.' })
    );
    expect(JSON.stringify(result)).not.toMatch(/heron|xoxp/);
    expect(written()).not.toMatch(/heron|xoxp/);
  });
});
