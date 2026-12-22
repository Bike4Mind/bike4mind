import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useQueryClient } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminGearClaim } from '@bike4mind/common';
import { ProfileTestWrapper, buildProfile } from '../../profileTestUtils';
import { GearClaimsCard } from './GearClaimsCard';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  summary: vi.fn(),
  user: { isAdmin: true } as { isAdmin: boolean; adminPermissions?: string[] },
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
// The hooks stay real, so the paths, the body and the refetch after a reset are covered too.
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: mocks.get, post: mocks.post } }));
vi.mock('@client/app/hooks/data/adminUserCredits', () => ({ useAdminCreditSummary: mocks.summary }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: mocks.user }) }));
vi.mock('sonner', () => ({ toast: mocks.toast }));

const claim = (overrides: Partial<AdminGearClaim> = {}): AdminGearClaim => ({
  kind: 'gear',
  key: 'voice',
  title: 'Gear: Voice',
  credits: 1250,
  status: 'paid',
  claimedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
  resettable: true,
  blockedReason: null,
  ...overrides,
});
const BONUS = claim({ kind: 'promotion', key: 'spring', title: 'Spring promo bonus', credits: 100 });
const QUEUED = claim({ kind: 'promotion', key: 'launch', title: 'Launch bonus', credits: 200, status: 'queued' });
const RESET = claim({ key: 'image', title: 'Gear: Image', status: 'reset', resettable: false });
const BLOCKED_REASON = 'Balance is 10, below the 1,250 credits this claim paid. Adjust credits first, then reset.';

const serverError = (message: string) =>
  new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 409,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: message },
  });

const serve = (...claims: AdminGearClaim[]) => mocks.get.mockResolvedValue({ data: { claims } });
const renderCard = () =>
  render(<GearClaimsCard user={buildProfile({ currentCredits: 5000 })} />, { wrapper: ProfileTestWrapper });

const openMenu = async (id: string) => fireEvent.click(await screen.findByTestId(`user-gear-claim-actions-${id}`));
const openDialog = async (id: string) => {
  await openMenu(id);
  fireEvent.click(await screen.findByTestId(`user-gear-claim-reset-${id}`));
  return screen.findByTestId('user-gear-claim-reset-dialog');
};
const reasonInput = () => screen.getByTestId('user-gear-claim-reset-dialog-reason-input');
const confirmButton = () => screen.getByTestId('user-gear-claim-reset-dialog-confirm-btn');
const submit = (reason = 'QA retest') => {
  fireEvent.change(reasonInput(), { target: { value: reason } });
  fireEvent.click(confirmButton());
};

describe('GearClaimsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user = { isAdmin: true };
    mocks.summary.mockReturnValue({ data: { balance: 3400 } });
    serve(claim(), BONUS, QUEUED, RESET);
  });

  it('lists each claim with its kind, credits and status', async () => {
    renderCard();
    const row = within(await screen.findByTestId('user-gear-claim-row-gear-voice'));
    expect(row.getByText('Gear: Voice')).toBeInTheDocument();
    expect(row.getByText('Gear reward')).toBeInTheDocument();
    expect(row.getByText('1,250')).toBeInTheDocument();
    expect(row.getByText('Paid')).toBeInTheDocument();
    expect(row.getByText('3 days ago')).toBeInTheDocument();
    const bonus = within(screen.getByTestId('user-gear-claim-row-promotion-launch'));
    expect(bonus.getByText('Campaign bonus')).toBeInTheDocument();
    expect(bonus.getByText('Queued')).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith('/api/admin/users/test-user-1/gear-claims');
  });

  it('gives a reset claim no menu', async () => {
    renderCard();
    expect(within(await screen.findByTestId('user-gear-claim-row-gear-image')).getByText('Reset')).toBeInTheDocument();
    expect(screen.queryByTestId('user-gear-claim-actions-gear-image')).not.toBeInTheDocument();
    expect(screen.getByTestId('user-gear-claim-actions-gear-voice')).toHaveAttribute(
      'aria-label',
      'Actions for Gear: Voice'
    );
  });

  it('gives an admin without gears:reset_claims no menu on any row', async () => {
    mocks.user = { isAdmin: false, adminPermissions: ['support:read', 'credits:adjust'] };
    renderCard();
    await screen.findByTestId('user-gear-claim-row-gear-voice');
    expect(screen.queryByTestId('user-gear-claim-actions-gear-voice')).not.toBeInTheDocument();
  });

  it('says when the user has claimed nothing', async () => {
    serve();
    renderCard();
    expect(await screen.findByText('This user has not claimed any gear rewards or bonuses.')).toBeInTheDocument();
  });

  it('offers a retry when the claims fail to load', async () => {
    mocks.get.mockRejectedValueOnce(new Error('down'));
    renderCard();
    expect(await screen.findByText('Gear claims could not be loaded.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(await screen.findByTestId('user-gear-claim-row-gear-voice')).toBeInTheDocument();
  });

  it('disables a blocked reset and says why', async () => {
    serve(claim({ resettable: false, blockedReason: BLOCKED_REASON }));
    renderCard();
    await openMenu('gear-voice');
    const item = await screen.findByTestId('user-gear-claim-reset-gear-voice');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAttribute('title', BLOCKED_REASON);
    expect(within(item).getByText(BLOCKED_REASON)).toBeInTheDocument();
    fireEvent.click(item);
    expect(screen.queryByTestId('user-gear-claim-reset-dialog')).not.toBeInTheDocument();
  });

  it('previews a paid gear reset from the current balance', async () => {
    renderCard();
    const dialog = within(await openDialog('gear-voice'));
    expect(dialog.getByText('Reset gear reward claim')).toBeInTheDocument();
    expect(
      dialog.getByText('Gear: Voice for ada@example.com. The user can claim it again after this.')
    ).toBeInTheDocument();
    expect(screen.getByTestId('user-gear-claim-reset-preview').textContent).toBe(
      'Credits taken back: 1,250. Their balance goes from 3,400 to 2,150.'
    );
    expect(confirmButton()).toHaveTextContent('Reset and take back 1,250 credits');
  });

  it('shows and previews only what did not expire of a partly expired claim', async () => {
    mocks.post.mockResolvedValue({
      data: { outcome: 'reset', was: 'paid', creditsTakenBack: 1000, creditsExpired: 250, balance: 2400 },
    });
    serve(claim({ expiredCredits: 250 }));
    renderCard();
    expect(await screen.findByText('250 expired')).toBeInTheDocument();
    await openDialog('gear-voice');
    expect(screen.getByTestId('user-gear-claim-reset-preview').textContent).toBe(
      'Credits taken back: 1,000. The other 250 already expired. Their balance goes from 3,400 to 2,400.'
    );
    expect(confirmButton()).toHaveTextContent('Reset and take back 1,000 credits');
    submit();
    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith(
        'Claim reset. 1,000 credits taken back. 250 had already expired.'
      )
    );
  });

  it('says nothing is taken back from a claim that expired whole', async () => {
    serve(claim({ expiredCredits: 1250 }));
    renderCard();
    await openDialog('gear-voice');
    expect(screen.getByTestId('user-gear-claim-reset-preview').textContent).toBe(
      'All 1,250 credits already expired, so nothing is taken back.'
    );
    expect(confirmButton().textContent).toBe('Reset claim');
  });

  it('adds the campaign line for a bonus, and falls back to the profile balance', async () => {
    mocks.summary.mockReturnValue({ data: undefined });
    renderCard();
    const dialog = within(await openDialog('promotion-spring'));
    expect(dialog.getByText('Reset campaign bonus claim')).toBeInTheDocument();
    expect(dialog.getByText('Credits taken back: 100. Their balance goes from 5,000 to 4,900.')).toBeInTheDocument();
    expect(dialog.getByText("The campaign's claim count and spend each drop by this claim.")).toBeInTheDocument();
  });

  it('says a queued claim takes nothing back', async () => {
    mocks.post.mockResolvedValue({ data: { outcome: 'reset', was: 'queued', creditsTakenBack: 0, balance: 3400 } });
    renderCard();
    const dialog = within(await openDialog('promotion-launch'));
    expect(
      dialog.getByText('Not paid yet. The held reward is cancelled and nothing is taken back.')
    ).toBeInTheDocument();
    expect(confirmButton()).toHaveTextContent('Reset claim');
    submit();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith('Claim reset.'));
  });

  it('reports the credits taken back when a claim listed as queued had been paid by then', async () => {
    mocks.post.mockResolvedValue({ data: { outcome: 'reset', was: 'paid', creditsTakenBack: 200, balance: 3200 } });
    renderCard();
    await openDialog('promotion-launch');
    submit();
    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith('Claim reset. 200 credits taken back.')
    );
  });

  it('needs a reason of 5 characters', async () => {
    renderCard();
    await openDialog('gear-voice');
    expect(reasonInput()).toHaveAttribute(
      'placeholder',
      'Why is this claim being reset? (QA retest, wrong claim, ...)'
    );
    fireEvent.change(reasonInput(), { target: { value: 'abcd' } });
    expect(confirmButton()).toBeDisabled();
    expect(screen.getByTestId('user-gear-claim-reset-dialog-hint')).toHaveTextContent('Write at least 5 characters.');
    fireEvent.change(reasonInput(), { target: { value: 'abcde' } });
    expect(confirmButton()).toBeEnabled();
  });

  it('resets, reports what the server took back, and refreshes the row', async () => {
    // Paid less than listed: the toast must read the answer, not the row.
    mocks.post.mockResolvedValue({ data: { outcome: 'reset', was: 'paid', creditsTakenBack: 1200, balance: 2200 } });
    renderCard();
    await openDialog('gear-voice');
    serve(claim({ status: 'reset', resettable: false }));
    submit();
    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith('Claim reset. 1,200 credits taken back.')
    );
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith('/api/admin/users/test-user-1/gear-claims/reset', {
      kind: 'gear',
      key: 'voice',
      reason: 'QA retest',
    });
    await waitFor(() => expect(screen.queryByTestId('user-gear-claim-reset-dialog')).not.toBeInTheDocument());
    expect(within(screen.getByTestId('user-gear-claim-row-gear-voice')).getByText('Reset')).toBeInTheDocument();
  });

  it('holds the dialog while the reset is in flight', async () => {
    let finish = (_value: unknown) => {};
    mocks.post.mockReturnValue(new Promise(resolve => (finish = resolve)));
    renderCard();
    await openDialog('gear-voice');
    submit();
    await waitFor(() => expect(reasonInput()).toBeDisabled());
    expect(screen.getByTestId('user-gear-claim-reset-dialog-cancel-btn')).toBeDisabled();
    await act(async () => finish({ data: { outcome: 'nothing_to_reset' } }));
    await waitFor(() =>
      expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith('Nothing to reset. This claim was already reset.')
    );
    expect(screen.queryByTestId('user-gear-claim-reset-dialog')).not.toBeInTheDocument();
  });

  it('keeps the dialog open with the server message when the reset fails', async () => {
    mocks.post.mockRejectedValue(serverError(BLOCKED_REASON));
    renderCard();
    await openDialog('gear-voice');
    submit();
    expect(await screen.findByTestId('user-gear-claim-reset-error')).toHaveTextContent(BLOCKED_REASON);
    expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(`Could not reset the claim. ${BLOCKED_REASON}`);
    expect(reasonInput()).toHaveValue('QA retest');
  });

  it('shows the paid preview once a queued claim is paid behind the open dialog', async () => {
    mocks.post.mockRejectedValue(serverError('Try again'));
    renderCard();
    await openDialog('promotion-launch');
    serve({ ...QUEUED, status: 'paid' });
    submit();
    expect(await screen.findByText('Credits taken back: 200. Their balance goes from 3,400 to 3,200.')).toBeVisible();
  });

  it('works from the keyboard and returns focus to the row menu', async () => {
    const user = userEvent.setup();
    renderCard();
    const trigger = await screen.findByTestId('user-gear-claim-actions-gear-voice');
    act(() => trigger.focus());
    await user.keyboard('{Enter}');
    await screen.findByTestId('user-gear-claim-reset-gear-voice');
    await user.keyboard('{Enter}');
    await screen.findByTestId('user-gear-claim-reset-dialog');
    await waitFor(() => expect(reasonInput()).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('user-gear-claim-reset-dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  describe('focus after a completed reset', () => {
    // Real focus and keys: fireEvent never focuses the trigger, so the dialog would have nothing to restore.
    let refetchAll = () => Promise.resolve();
    const RefetchProbe = () => {
      const client = useQueryClient();
      useEffect(() => {
        refetchAll = () => client.invalidateQueries();
      }, [client]);
      return null;
    };
    const resetFromKeyboard = async () => {
      const user = userEvent.setup();
      const trigger = await screen.findByTestId('user-gear-claim-actions-gear-voice');
      act(() => trigger.focus());
      await user.keyboard('{Enter}');
      await screen.findByTestId('user-gear-claim-reset-gear-voice');
      await user.keyboard('{Enter}');
      await screen.findByTestId('user-gear-claim-reset-dialog');
      await waitFor(() => expect(reasonInput()).toHaveFocus());
      await user.keyboard('QA retest');
      await user.click(confirmButton());
      await waitFor(() => expect(screen.queryByTestId('user-gear-claim-reset-dialog')).not.toBeInTheDocument());
    };
    const trigger = () => screen.queryByTestId('user-gear-claim-actions-gear-voice');
    const region = () => screen.getByTestId('user-gear-claims-region');

    beforeEach(() => {
      mocks.post.mockResolvedValue({ data: { outcome: 'reset', was: 'paid', creditsTakenBack: 1250, balance: 2150 } });
      mocks.get.mockResolvedValueOnce({ data: { claims: [claim(), BONUS] } });
    });

    it('moves to the claims table when the refetch removes the row menu before the dialog closes', async () => {
      serve(claim({ status: 'reset', resettable: false }), BONUS);
      renderCard();
      await resetFromKeyboard();
      expect(trigger()).not.toBeInTheDocument();
      await waitFor(() => expect(document.body).not.toHaveFocus());
      expect(region()).toHaveFocus();
    });

    it('stays on the claims table when a later refetch removes the row menu', async () => {
      serve(claim(), BONUS);
      render(
        <>
          <GearClaimsCard user={buildProfile({ currentCredits: 5000 })} />
          <RefetchProbe />
        </>,
        { wrapper: ProfileTestWrapper }
      );
      await resetFromKeyboard();
      expect(trigger()).toBeInTheDocument();
      serve(claim({ status: 'reset', resettable: false }), BONUS);
      await act(() => refetchAll());
      await waitFor(() => expect(trigger()).not.toBeInTheDocument());
      expect(document.body).not.toHaveFocus();
      expect(region()).toHaveFocus();
    });

    it('stays on the claims region when the refetch fails and the table gives way to the error', async () => {
      mocks.get.mockRejectedValue(new Error('down'));
      renderCard();
      await resetFromKeyboard();
      expect(await screen.findByText('Gear claims could not be loaded.')).toBeInTheDocument();
      await waitFor(() => expect(document.body).not.toHaveFocus());
      expect(region()).toHaveFocus();
    });
  });
});
