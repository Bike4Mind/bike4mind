import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_URL_POLL_INTERVAL_MS, useFileUrlWhenReady } from './useFileUrlWhenReady';

const byId = vi.hoisted(() => vi.fn());
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: byId }));

describe('useFileUrlWhenReady', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    byId.mockReset().mockResolvedValue({ moderationStatus: 'pending' });
  });
  afterEach(() => vi.useRealTimers());

  it('does not wait on the by-id read for a listing-only file with no link', async () => {
    const file = { id: 'f1', moderationStatus: 'pending' as const, listingOnly: true };
    const { result } = renderHook(() => useFileUrlWhenReady(file, undefined));

    await vi.advanceTimersByTimeAsync(FILE_URL_POLL_INTERVAL_MS * 3);

    expect(result.current).toEqual({ fileUrl: undefined, waiting: false });
    expect(byId).not.toHaveBeenCalled();
  });
});
