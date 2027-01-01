import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const error = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error, success: vi.fn() } }));
vi.mock('@client/app/utils/sessionsAPICalls', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  cloneSession: vi.fn().mockRejectedValue(new Error('refused')),
}));

import { useCloneSession } from './sessions';

describe('useCloneSession', () => {
  it('toasts a failed clone', async () => {
    const { result } = renderHook(() => useCloneSession(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    });

    await act(() => result.current.mutateAsync('s1').catch(() => undefined));

    expect(error).toHaveBeenCalledWith('Could not clone this notebook. Please try again.');
  });
});
