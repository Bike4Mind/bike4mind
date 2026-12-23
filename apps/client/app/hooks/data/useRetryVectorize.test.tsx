import type { IFabFileDocument } from '@bike4mind/common';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCurrentRepairState, useRetryVectorize } from './useRetryVectorize';

const { post, toastError, getFile } = vi.hoisted(() => ({ post: vi.fn(), toastError: vi.fn(), getFile: vi.fn() }));
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: getFile }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post } }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

describe('useRetryVectorize', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    [429, "You've reached the hourly upload limit. Try again later."],
    [500, "Couldn't start the retry. Try again."],
  ])('explains a %s', async (status, message) => {
    post.mockRejectedValue({ isAxiosError: true, response: { status } });
    const { result } = renderHook(() => useRetryVectorize(), { wrapper });

    result.current.mutate('f1');

    await waitFor(() => expect(toastError).toHaveBeenCalledWith(message));
  });
});

describe('useCurrentRepairState', () => {
  beforeEach(() => vi.clearAllMocks());

  const stale = { id: 'f1', chunkCount: 4, error: 'boom', vectorizeRepairAttempts: 3 } as IFabFileDocument;

  it('trusts the server over a stored copy that still shows the failure', async () => {
    getFile.mockResolvedValue({ ...stale, vectorized: true, error: null });
    const { result } = renderHook(() => useCurrentRepairState(stale), { wrapper });

    expect(result.current).toBe('gaveUp');
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('does not read a file that looks healthy', () => {
    renderHook(() => useCurrentRepairState({ ...stale, vectorized: true }), { wrapper });

    expect(getFile).not.toHaveBeenCalled();
  });
});
