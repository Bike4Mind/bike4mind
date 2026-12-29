import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';

const { repo, emitMetrics } = vi.hoisted(() => ({
  repo: { lastGoodCount: vi.fn(), replace: vi.fn(), recordFailure: vi.fn(), lookup: vi.fn() },
  emitMetrics: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('@bike4mind/db-core', () => ({ connectDB: vi.fn() }));
vi.mock('@bike4mind/database/models/auth/TorExitListModel', () => ({ torExitListRepository: repo }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://%STAGE%' } }));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({ emitMetrics }));

import { handler, parseExitList, TOR_EXIT_LIST_URL } from './torExitRefresh';

const respondWith = (body: string, init?: ResponseInit) => {
  const fetchMock = vi.fn(async () => new Response(body, init));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
const failuresMetric = (value: number) => [
  'Lumina5/TorExitList',
  [{ name: 'RefreshFailures', value, dimensions: { Stage: 'test' } }],
];

describe('parseExitList', () => {
  it('keeps valid addresses once and drops every other line', () => {
    const text = '192.0.2.1\r\n  192.0.2.2 \n192.0.2.1\n2001:DB8::1\n\n# comment\n192.0.2.999\n<html>\n192.0.2.3/32\n';
    expect([...parseExitList(text)]).toEqual(['192.0.2.1', '192.0.2.2', '2001:db8::1']);
  });
});

describe('handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Logger, 'info').mockImplementation(() => {});
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    repo.lastGoodCount.mockResolvedValue(0);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('stores a good list and reports no failure', async () => {
    const fetchMock = respondWith('192.0.2.1\n192.0.2.2\n');
    await expect(handler()).resolves.toEqual({ status: 'success', count: 2 });
    expect(fetchMock).toHaveBeenCalledWith(TOR_EXIT_LIST_URL, expect.anything());
    expect(repo.replace).toHaveBeenCalledWith(new Set(['192.0.2.1', '192.0.2.2']), expect.any(Date));
    expect(emitMetrics).toHaveBeenCalledExactlyOnceWith(...failuresMetric(0));
  });

  it.each([
    ['an empty list', '', undefined, /empty/i],
    ['a page with no addresses', '<html>down</html>', undefined, /empty/i],
    ['a list under half the last good size', '192.0.2.1\n192.0.2.2\n', undefined, /under half/],
    ['an HTTP failure', '192.0.2.1\n', { status: 503 }, /HTTP 503/],
  ])('keeps the stored entries, records the failure and throws on %s', async (_, body, init, message) => {
    repo.lastGoodCount.mockResolvedValue(5);
    respondWith(body, init);
    await expect(handler()).rejects.toThrow(message);
    expect(repo.replace).not.toHaveBeenCalled();
    expect(repo.recordFailure).toHaveBeenCalledWith(expect.stringMatching(message), expect.any(Date));
    expect(emitMetrics).toHaveBeenCalledExactlyOnceWith(...failuresMetric(1));
  });

  it('reports the original failure when recording it fails too', async () => {
    respondWith('', { status: 500 });
    repo.recordFailure.mockRejectedValue(new Error('db down'));
    await expect(handler()).rejects.toThrow('HTTP 500');
    expect(emitMetrics).toHaveBeenCalledExactlyOnceWith(...failuresMetric(1));
  });
});
