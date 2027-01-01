import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_URL_POLL_WINDOW_MS } from '@client/app/hooks/useFileUrlWhenReady';

const h = vi.hoisted(() => ({ byId: vi.fn(), content: vi.fn() }));
vi.mock('./filesAPICalls', () => ({ getFabFileByIdFromServer: h.byId }));
vi.mock('./fabFileUtils', () => ({ getContentFromFabfile: h.content }));

import { readFabFileText } from './readFabFileText';

const LINK = 'https://files.test/new';
const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } });
const file = (moderationStatus: string, fileUrl?: string) => ({
  id: 'f1',
  mimeType: 'text/markdown',
  moderationStatus,
  fileUrl,
});
const read = (options: { fileUrl?: string; signal?: AbortSignal } = {}) => {
  const outcome = vi.fn();
  void readFabFileText({ id: 'f1', fileUrl: LINK, mimeType: 'text/markdown', ...options }).then(
    text => outcome(text),
    error => outcome(error)
  );
  return outcome;
};

describe('readFabFileText', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.byId.mockReset();
    h.content.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('waits for the link to come back, even when it is the same link', async () => {
    h.content.mockRejectedValueOnce(httpError(404)).mockResolvedValue('new text');
    h.byId.mockResolvedValueOnce(file('scanning')).mockResolvedValue(file('clean', LINK));

    const outcome = read();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(outcome).toHaveBeenCalledExactlyOnceWith('new text');
  });

  it('reads the same link again when the server already hands it out', async () => {
    h.content.mockRejectedValueOnce(httpError(404)).mockResolvedValue('new text');
    h.byId.mockResolvedValue(file('clean', LINK));

    const outcome = read();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toHaveBeenCalledExactlyOnceWith('new text');
  });

  it('looks the file up when the caller has no link yet', async () => {
    h.content.mockResolvedValue('new text');
    h.byId.mockResolvedValueOnce(file('pending')).mockResolvedValue(file('clean', LINK));

    const outcome = read({ fileUrl: undefined });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(outcome).toHaveBeenCalledExactlyOnceWith('new text');
    expect(h.content).toHaveBeenCalledOnce();
  });

  it.each(['blocked', 'clean'])('stops at once when a %s file has no link', async status => {
    const missing = httpError(404);
    h.content.mockRejectedValue(missing);
    h.byId.mockResolvedValue(file(status));

    const outcome = read();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toHaveBeenCalledExactlyOnceWith(missing);
    expect(h.byId).toHaveBeenCalledOnce();
  });

  it('gives up after a few reads of a link that never works', async () => {
    const missing = httpError(404);
    h.content.mockRejectedValue(missing);
    h.byId.mockResolvedValue(file('clean', LINK));

    const outcome = read();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(outcome).toHaveBeenCalledExactlyOnceWith(missing);
    const lookups = h.byId.mock.calls.length;
    await vi.advanceTimersByTimeAsync(FILE_URL_POLL_WINDOW_MS);
    expect(h.byId).toHaveBeenCalledTimes(lookups);
  });

  it.each([
    ['the file never becomes ready', () => Promise.resolve(file('scanning'))],
    [
      'a lookup stalls',
      (_: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('canceled')))),
    ],
  ])('ends the wait with the read error when %s', async (_, lookup) => {
    const missing = httpError(404);
    h.content.mockRejectedValue(missing);
    h.byId.mockImplementation(lookup);

    const outcome = read();
    await vi.advanceTimersByTimeAsync(FILE_URL_POLL_WINDOW_MS - 1_000);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(outcome).toHaveBeenCalledExactlyOnceWith(missing);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry other read errors', async () => {
    const broken = httpError(500);
    h.content.mockRejectedValue(broken);

    const outcome = read();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toHaveBeenCalledExactlyOnceWith(broken);
    expect(h.byId).not.toHaveBeenCalled();
  });

  it('stops at once when a retried read fails for another reason', async () => {
    const broken = httpError(500);
    h.content.mockRejectedValueOnce(httpError(404)).mockRejectedValue(broken);
    h.byId.mockResolvedValue(file('clean', LINK));

    const outcome = read();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toHaveBeenCalledExactlyOnceWith(broken);
  });

  it('reports a failed lookup', async () => {
    const broken = httpError(500);
    h.content.mockRejectedValue(httpError(404));
    h.byId.mockRejectedValue(broken);

    const outcome = read();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toHaveBeenCalledExactlyOnceWith(broken);
  });

  it('does not start asking when the caller aborted during the first read', async () => {
    const first = Promise.withResolvers<string>();
    h.content.mockReturnValue(first.promise);
    const controller = new AbortController();

    const outcome = read({ signal: controller.signal });
    controller.abort();
    first.reject(httpError(404));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toHaveBeenCalledOnce();
    expect(h.byId).not.toHaveBeenCalled();
  });

  it('stops asking once the caller aborts', async () => {
    h.content.mockRejectedValue(httpError(404));
    h.byId.mockResolvedValue(file('scanning'));
    const controller = new AbortController();

    const outcome = read({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(2_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    const lookups = h.byId.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.byId).toHaveBeenCalledTimes(lookups);
  });
});

it('asks for no fresh link for a listing-only file', async () => {
  h.content.mockReset().mockRejectedValue(httpError(404));
  h.byId.mockReset();

  await expect(
    readFabFileText({ id: 'f1', fileUrl: LINK, mimeType: 'text/markdown', listingOnly: true })
  ).rejects.toThrow('HTTP 404');
  expect(h.byId).not.toHaveBeenCalled();
});
