import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useRetryVectorize } from './useRetryVectorize';

const { post, toastError } = vi.hoisted(() => ({ post: vi.fn(), toastError: vi.fn() }));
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
