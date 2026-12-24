import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchStoredFile, STORED_FILE_MAX_RETRIES } from './fetchStoredFile';

const reply = (status: number) => ({ ok: status === 200, status, arrayBuffer: async () => new ArrayBuffer(3) });
const fetchMock = vi.fn();

describe('fetchStoredFile', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retries a 404 until the file is served', async () => {
    fetchMock.mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(404)).mockResolvedValue(reply(200));
    const result = fetchStoredFile('/f', new AbortController().signal);
    await vi.runAllTimersAsync();
    expect((await result).byteLength).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['gives up on a lasting 404', 404, STORED_FILE_MAX_RETRIES + 1],
    ['does not retry another error', 500, 1],
  ])('%s', async (_, status, calls) => {
    fetchMock.mockResolvedValue(reply(status));
    const result = expect(fetchStoredFile('/f', new AbortController().signal)).rejects.toThrow('Failed to fetch file');
    await vi.runAllTimersAsync();
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it('stops retrying once aborted', async () => {
    fetchMock.mockResolvedValue(reply(404));
    const controller = new AbortController();
    const result = expect(fetchStoredFile('/f', controller.signal)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.runAllTimersAsync();
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
