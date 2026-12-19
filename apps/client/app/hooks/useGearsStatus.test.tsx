import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, act } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';

const { apiPost, apiGet, userState } = vi.hoisted(() => ({
  apiPost: vi.fn(),
  apiGet: vi.fn(),
  userState: { currentUser: { emailVerified: false } },
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: apiGet, post: apiPost },
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (state: typeof userState) => unknown) => selector(userState),
}));

import {
  invalidateGearsStatusWhileLocked,
  useClaimGear,
  useGearsStatus,
  type GearKey,
  type GearStatus,
  type GearsStatusResponse,
} from './useGearsStatus';

const gear = (key: GearKey, unlocked: boolean): GearStatus => ({
  key,
  kind: 'destination',
  unlocked,
  credits: 0,
  title: key,
  tagline: '',
  intro: '',
  cta: '',
  ctaAction: '',
});

const seed = (queryClient: QueryClient, gears: GearStatus[]) => {
  const response: GearsStatusResponse = {
    gears,
    totalUnlocked: gears.filter(g => g.unlocked).length,
  };
  queryClient.setQueryData(['gears', 'status'], response);
};

describe('useGearsStatus trust changes', () => {
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    vi.useFakeTimers();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiGet.mockReset();
    userState.currentUser.emailVerified = false;
  });

  afterEach(() => {
    queryClient.clear();
    vi.useRealTimers();
  });

  it('refreshes an age-held reward while mounted and stops polling once eligible', async () => {
    seed(queryClient, [{ ...gear('projects', true), rewardPending: true, pendingReason: 'too_new' }]);
    apiGet.mockResolvedValue({ data: { gears: [{ ...gear('projects', true), claimable: true }], totalUnlocked: 1 } });
    const { result } = renderHook(() => useGearsStatus(), { wrapper });
    expect(result.current.data?.gears[0].pendingReason).toBe('too_new');
    expect(apiGet).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_001);
    });
    expect(apiGet).toHaveBeenCalledExactlyOnceWith('/api/gears/status');
    expect(result.current.data?.gears[0].claimable).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(apiGet).toHaveBeenCalledTimes(1);
  });

  it.each(['unverified', 'reward_check'] as const)('does not poll a %s hold', async pendingReason => {
    seed(queryClient, [{ ...gear('projects', true), rewardPending: true, pendingReason }]);
    renderHook(() => useGearsStatus(), { wrapper });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(apiGet).not.toHaveBeenCalled();
  });

  it.each([true, false])('refreshes when pushed email verification changes to %s', async emailVerified => {
    userState.currentUser.emailVerified = !emailVerified;
    seed(queryClient, [{ ...gear('projects', true), rewardPending: true, pendingReason: 'unverified' }]);
    apiGet.mockResolvedValue({
      data: { gears: [{ ...gear('projects', true), claimable: emailVerified }], totalUnlocked: 1 },
    });
    const { result, rerender } = renderHook(() => useGearsStatus(), { wrapper });
    expect(apiGet).not.toHaveBeenCalled();

    await act(async () => {
      userState.currentUser.emailVerified = emailVerified;
      rerender();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(apiGet).toHaveBeenCalledExactlyOnceWith('/api/gears/status');
    expect(result.current.data?.gears[0].claimable).toBe(emailVerified);
  });

  it('shares one verification refresh across multiple mounted observers', async () => {
    seed(queryClient, [{ ...gear('projects', true), rewardPending: true, pendingReason: 'unverified' }]);
    const response = Promise.withResolvers<{ data: GearsStatusResponse }>();
    apiGet.mockReturnValue(response.promise);
    const { rerender } = renderHook(() => [useGearsStatus(), useGearsStatus()], { wrapper });

    await act(async () => {
      userState.currentUser.emailVerified = true;
      rerender();
    });
    expect(apiGet).toHaveBeenCalledTimes(1);
    await act(async () => {
      response.resolve({ data: { gears: [{ ...gear('projects', true), claimable: true }], totalUnlocked: 1 } });
    });
  });
});

describe('invalidateGearsStatusWhileLocked', () => {
  let queryClient: QueryClient;
  let invalidateSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue();
  });

  it('invalidates when the target gear is cached and still locked', () => {
    seed(queryClient, [gear('datalakes', false)]);
    invalidateGearsStatusWhileLocked(queryClient, ['datalakes']);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['gears', 'status'] });
  });

  it('does not invalidate once the target gear is already unlocked', () => {
    seed(queryClient, [gear('datalakes', true)]);
    invalidateGearsStatusWhileLocked(queryClient, ['datalakes']);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('does nothing when no status is cached (no observers to update)', () => {
    invalidateGearsStatusWhileLocked(queryClient, ['datalakes']);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates when any one of several gears is still locked', () => {
    seed(queryClient, [gear('datalakes', true), gear('files', false)]);
    invalidateGearsStatusWhileLocked(queryClient, ['datalakes', 'files']);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it('does not invalidate when every listed gear is unlocked', () => {
    seed(queryClient, [gear('datalakes', true), gear('files', true)]);
    invalidateGearsStatusWhileLocked(queryClient, ['datalakes', 'files']);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('does not invalidate when the listed gear is absent from the cached status', () => {
    seed(queryClient, [gear('files', true)]);
    invalidateGearsStatusWhileLocked(queryClient, ['datalakes']);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});

describe('useClaimGear', () => {
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const claimable = (key: GearKey) => ({ ...gear(key, true), claimable: true });
  const cachedClaimable = (key: GearKey) =>
    queryClient.getQueryData<GearsStatusResponse>(['gears', 'status'])?.gears.find(g => g.key === key)?.claimable;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    apiPost.mockReset();
    seed(queryClient, [claimable('projects'), claimable('agents')]);
  });

  it('posts the key, then clears only that gear in the cache and refetches the status', async () => {
    apiPost.mockResolvedValue({ data: { key: 'projects', creditsAwarded: 1000 } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useClaimGear(), { wrapper });

    await act(() => result.current.mutateAsync({ key: 'projects' }));

    expect(apiPost).toHaveBeenCalledWith('/api/gears/claim', { key: 'projects' });
    expect(cachedClaimable('projects')).toBe(false);
    expect(cachedClaimable('agents')).toBe(true);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['gears', 'status'] });
  });

  it('leaves the gear claimable when the claim fails, so the button stays for a retry', async () => {
    apiPost.mockRejectedValue(new Error('500'));
    const { result } = renderHook(() => useClaimGear(), { wrapper });

    await act(async () => {
      await expect(result.current.mutateAsync({ key: 'projects' })).rejects.toThrow('500');
    });

    expect(cachedClaimable('projects')).toBe(true);
  });

  describe('with campaign bonuses', () => {
    const ready = (key: string) => ({
      key,
      credits: 250,
      state: 'ready' as const,
      startsAt: '2026-12-01T12:00:00.000Z',
      endsAt: '2026-12-25T12:00:00.000Z',
      claimBy: '2027-01-01T12:00:00.000Z',
      title: null,
      blurb: null,
    });
    const cachedPromotionStates = () =>
      queryClient
        .getQueryData<GearsStatusResponse>(['gears', 'status'])
        ?.gears.find(g => g.key === 'projects')
        ?.promotions?.map(p => p.state);

    beforeEach(() => {
      seed(queryClient, [{ ...claimable('projects'), promotions: [ready('a'), ready('b')] }]);
    });

    it('posts one claim per ready bonus, in order, and sums what was paid', async () => {
      apiPost
        .mockResolvedValueOnce({
          data: { key: 'projects', promotion: 'a', creditsAwarded: 500, promotionState: 'claimed' },
        })
        .mockResolvedValueOnce({
          data: { key: 'projects', promotion: 'b', creditsAwarded: 250, promotionState: 'claimed' },
        });
      const { result } = renderHook(() => useClaimGear(), { wrapper });

      const outcome = await act(() => result.current.mutateAsync({ key: 'projects', promotions: ['a', 'b'] }));

      expect(apiPost.mock.calls).toEqual([
        ['/api/gears/claim', { key: 'projects', promotion: 'a' }],
        ['/api/gears/claim', { key: 'projects', promotion: 'b' }],
      ]);
      expect(outcome).toEqual({
        creditsAwarded: 750,
        queued: false,
        settledPromotions: [
          { key: 'a', state: 'claimed' },
          { key: 'b', state: 'claimed' },
        ],
      });
      expect(cachedPromotionStates()).toEqual(['claimed', 'claimed']);
    });

    it('keeps what the first claim paid when a later bonus is refused', async () => {
      apiPost
        .mockResolvedValueOnce({ data: { key: 'projects', promotion: 'a', creditsAwarded: 500 } })
        .mockRejectedValueOnce(
          new AxiosError('Conflict', '409', undefined, undefined, {
            status: 409,
            data: { error: 'campaign_limit_reached' },
          } as AxiosResponse)
        );
      const { result } = renderHook(() => useClaimGear(), { wrapper });

      const outcome = await act(() => result.current.mutateAsync({ key: 'projects', promotions: ['a', 'b'] }));

      expect(outcome).toEqual({
        creditsAwarded: 500,
        queued: false,
        settledPromotions: [{ key: 'a', state: 'claimed' }],
        laterRefusal: 'campaign_limit_reached',
      });
      expect(cachedPromotionStates()).toEqual(['claimed', 'ready']);
    });

    it('leaves a refused middle bonus, and the ones after it, unclaimed', async () => {
      seed(queryClient, [{ ...claimable('projects'), promotions: [ready('a'), ready('b'), ready('c')] }]);
      apiPost
        .mockResolvedValueOnce({ data: { key: 'projects', promotion: 'a', creditsAwarded: 500 } })
        .mockRejectedValueOnce(
          new AxiosError('Conflict', '409', undefined, undefined, {
            status: 409,
            data: { error: 'promotion_ended' },
          } as AxiosResponse)
        );
      const { result } = renderHook(() => useClaimGear(), { wrapper });

      const outcome = await act(() => result.current.mutateAsync({ key: 'projects', promotions: ['a', 'b', 'c'] }));

      expect(apiPost).toHaveBeenCalledTimes(2);
      expect(outcome.settledPromotions).toEqual([{ key: 'a', state: 'claimed' }]);
      expect(cachedPromotionStates()).toEqual(['claimed', 'ready', 'ready']);
    });

    it('keeps the gear reward and leaves the bonus ready when the credit cap refused it', async () => {
      apiPost.mockResolvedValueOnce({
        data: { key: 'projects', promotion: 'a', creditsAwarded: 100, promotionRefused: 'credit_limit_reached' },
      });
      const { result } = renderHook(() => useClaimGear(), { wrapper });

      const outcome = await act(() => result.current.mutateAsync({ key: 'projects', promotions: ['a', 'b'] }));

      expect(apiPost).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({
        creditsAwarded: 100,
        queued: false,
        settledPromotions: [],
        laterRefusal: 'credit_limit_reached',
      });
      expect(cachedPromotionStates()).toEqual(['ready', 'ready']);
    });

    it('throws when the first bonus is refused, so the caller shows why', async () => {
      apiPost.mockRejectedValueOnce(new Error('409'));
      const { result } = renderHook(() => useClaimGear(), { wrapper });

      await act(async () => {
        await expect(result.current.mutateAsync({ key: 'projects', promotions: ['a', 'b'] })).rejects.toThrow('409');
      });
      expect(apiPost).toHaveBeenCalledTimes(1);
      expect(cachedPromotionStates()).toEqual(['ready', 'ready']);
    });

    it('reports a queued bonus', async () => {
      apiPost.mockResolvedValueOnce({
        data: { key: 'projects', promotion: 'a', queued: true, promotionState: 'queued' },
      });
      const { result } = renderHook(() => useClaimGear(), { wrapper });
      const outcome = await act(() => result.current.mutateAsync({ key: 'projects', promotions: ['a'] }));
      expect(outcome).toEqual({ creditsAwarded: 0, queued: true, settledPromotions: [{ key: 'a', state: 'queued' }] });
    });

    it('shows a queued bonus as queued beside a paid one, before the status refetch', async () => {
      // The first answer pays the gear's own reward but holds its bonus, so `queued` alone can't tell.
      apiPost
        .mockResolvedValueOnce({
          data: { key: 'projects', promotion: 'a', creditsAwarded: 250, queued: true, promotionState: 'queued' },
        })
        .mockResolvedValueOnce({
          data: { key: 'projects', promotion: 'b', creditsAwarded: 500, promotionState: 'claimed' },
        });
      const { result } = renderHook(() => useClaimGear(), { wrapper });

      await act(() => result.current.mutateAsync({ key: 'projects', promotions: ['a', 'b'] }));

      expect(cachedPromotionStates()).toEqual(['queued', 'claimed']);
    });
  });
});
