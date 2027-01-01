import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get } }));

import { adminActionCountsQueryKey } from './adminActionCounts';
import { usePaymentReviews } from './paymentReviews';

afterEach(() => focusManager.setFocused(undefined));

it('refetches the list and the admin counts when the tab regains focus', async () => {
  get.mockResolvedValue({ data: { data: [], truncated: false, openCount: 0, livemode: false } });
  // The app turns focus refetching off by default; the hook has to opt in.
  const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } } });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => usePaymentReviews({ state: 'open' }), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(get).toHaveBeenCalledWith('/api/admin/payment-reviews', { params: { state: 'open' } });
  expect(invalidate).not.toHaveBeenCalled();

  act(() => focusManager.setFocused(false));
  act(() => focusManager.setFocused(true));

  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expect(invalidate).toHaveBeenCalledWith({ queryKey: adminActionCountsQueryKey });
});
