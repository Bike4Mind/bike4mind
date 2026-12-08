import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';
import en from '@client/app/locales/en.json';
import type { DelegatedAssignmentRow, DelegatedInviteRow } from '@client/app/utils/delegatedInviteAPICalls';

const h = vi.hoisted(() => ({
  assignments: vi.fn(),
  mine: vi.fn(),
  send: vi.fn(),
  cancel: vi.fn(),
  resend: vi.fn(),
  submitReferral: vi.fn(),
  copy: vi.fn(),
}));

vi.mock('@client/app/contexts/UserContext', async () => {
  const { create } = await import('zustand');
  return {
    useUser: create(() => ({
      currentUser: { id: 'sender', name: 'Sender', numReferralsAvailable: 2 },
      refreshUser: vi.fn(),
    })),
  };
});
vi.mock('@client/app/utils/regInviteAPICalls', () => ({
  submitReferral: h.submitReferral,
  submitUserInvitation: vi.fn(),
  createRegInvites: vi.fn(),
  deleteRegInvites: vi.fn(),
  getRegInvitesFromServer: vi.fn(),
  updateRegInvites: vi.fn(),
}));
vi.mock('@client/app/hooks/data/referralSummary', () => ({
  useGetReferralSummary: () => ({
    data: {
      enabled: true,
      rewards: { firstAnswer: 10, firstPayment: 20, secondPayment: 30 },
      milestones: [],
      active: 0,
      invited: 0,
      subscribed: 0,
      creditsEarned: 0,
    },
  }),
}));
vi.mock('@client/app/hooks/data/referralLink', () => ({
  useGetReferralLink: () => ({ data: { url: 'https://app.example.com/r/abc' } }),
}));
vi.mock('@client/app/hooks/data/delegatedInvites', () => ({
  useMyDelegatedAssignments: () => ({ data: h.assignments() }),
  useMyDelegatedInvites: () => h.mine(),
  useSendDelegatedInvites: () => ({ mutateAsync: h.send, isPending: false }),
  useCancelDelegatedInvite: () => ({ mutate: h.cancel, isPending: false }),
  useResendDelegatedInvite: () => ({ mutate: h.resend, isPending: false }),
}));
vi.mock('@client/app/hooks/useCopyToClipboard', () => ({
  useCopyToClipboard: () => ({ copied: false, handleCopyToClipboard: h.copy }),
}));
vi.mock('react-i18next', () => {
  const lookup = (key: string) => key.split('.').reduce<unknown>((node, part) => (node as never)?.[part], en);
  const t = (key: string, opts: Record<string, unknown> = {}) => {
    const raw = lookup(key);
    if (typeof raw !== 'string') return key;
    return raw.replace(/\{\{(\w+)\}\}/g, (_, name) => String(opts[name] ?? ''));
  };
  return {
    useTranslation: () => ({ t, i18n: { language: 'en-US' } }),
    Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';
import { ReferralModal, useReferralModal } from './ReferralModal';

const theme = extendTheme({ ...getThemeConfig() });

const PARTNER: DelegatedAssignmentRow = {
  id: 'as1',
  package: { id: 'pk1', name: 'Partner prospect', tags: [] },
  pendingCap: 5,
  pendingCount: 2,
};
const OTHER: DelegatedAssignmentRow = {
  id: 'as2',
  package: { id: 'pk2', name: 'Trial group', tags: [] },
  pendingCap: 3,
  pendingCount: 0,
};

const invite = (over: Partial<DelegatedInviteRow>): DelegatedInviteRow => ({
  id: 'inv1',
  email: 'a@example.com',
  state: 'open',
  grantPackageId: 'pk1',
  packageName: 'Partner prospect',
  sentByAdmin: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: null,
  ...over,
});

const renderModal = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={theme}>
        <ReferralModal />
      </CssVarsProvider>
    </QueryClientProvider>
  );

const pickType = async (optionTestId: string) => {
  fireEvent.click(screen.getByTestId('referral-invite-type-select'));
  fireEvent.click(await screen.findByTestId(optionTestId));
};

beforeEach(() => {
  vi.clearAllMocks();
  h.assignments.mockReturnValue([]);
  h.mine.mockReturnValue({ data: [], isPending: false, isError: false });
  useReferralModal.setState({ isOpen: true, grantPackageId: null, lastSend: null, delegatedSending: false });
});

describe('ReferralModal delegated invites', () => {
  it('shows no invite type select and no list for a user without assignments', () => {
    renderModal();
    expect(screen.queryByTestId('referral-invite-type-select')).toBeNull();
    expect(screen.queryByTestId('referral-your-invites')).toBeNull();
    expect(screen.getByTestId('referral-link')).toBeInTheDocument();
  });

  it('offers standard referral and each package with its pending count', async () => {
    h.assignments.mockReturnValue([PARTNER, OTHER]);
    renderModal();
    expect(screen.getByTestId('referral-invite-type-select')).toHaveTextContent('Standard referral');
    fireEvent.click(screen.getByTestId('referral-invite-type-select'));
    expect(await screen.findByTestId('referral-invite-type-option-pk1')).toHaveTextContent(
      'Partner prospect (2 of 5 pending)'
    );
    expect(screen.getByTestId('referral-invite-type-option-pk2')).toHaveTextContent('Trial group (0 of 3 pending)');
  });

  it('hides the share link and rewards and shows the send panel once a package is picked', async () => {
    h.assignments.mockReturnValue([PARTNER]);
    renderModal();
    expect(screen.getByTestId('referral-modal-rewards')).toBeInTheDocument();
    await pickType('referral-invite-type-option-pk1');
    expect(screen.queryByTestId('referral-link')).toBeNull();
    expect(screen.queryByTestId('referral-modal-rewards')).toBeNull();
    expect(screen.queryByTestId('referral-submit-button')).toBeNull();
    expect(screen.getByTestId('referral-delegated-pending')).toHaveTextContent('2 of 5 pending');
    expect(screen.getByTestId('referral-delegated-limit-hint')).toHaveTextContent(
      'Slots free up when someone signs up, an invite expires, or you cancel one.'
    );
  });

  it('switches the submit path: standard posts a referral, a package posts a delegated send', async () => {
    h.assignments.mockReturnValue([PARTNER]);
    h.submitReferral.mockResolvedValue({ sent: ['s@example.com'], failed: [] });
    renderModal();
    fireEvent.change(screen.getByTestId('referral-email-input'), { target: { value: 's@example.com' } });
    fireEvent.click(screen.getByTestId('referral-submit-button'));
    await waitFor(() => expect(h.submitReferral).toHaveBeenCalledTimes(1));
    expect(h.send).not.toHaveBeenCalled();

    act(() => useReferralModal.getState().open());
    await pickType('referral-invite-type-option-pk1');
    fireEvent.change(screen.getByTestId('referral-delegated-emails-input'), {
      target: { value: 'One@Example.com, two@example.com one@example.com' },
    });
    fireEvent.change(screen.getByTestId('referral-delegated-message-input'), { target: { value: 'Welcome' } });
    fireEvent.click(screen.getByTestId('referral-delegated-send-btn'));
    expect(h.send).toHaveBeenCalledWith({
      grantPackageId: 'pk1',
      emails: ['one@example.com', 'two@example.com'],
      message: 'Welcome',
    });
    expect(h.submitReferral).toHaveBeenCalledTimes(1);
  });

  it('shows each address outcome and each new code once with a copy button', async () => {
    h.assignments.mockReturnValue([PARTNER]);
    h.send.mockResolvedValue({
      results: [
        { email: 'new@example.com', outcome: 'sent', code: 'CODE-123' },
        { email: 'have@example.com', outcome: 'has_account' },
        { email: 'full@example.com', outcome: 'cap_reached' },
      ],
    });
    renderModal();
    await pickType('referral-invite-type-option-pk1');
    fireEvent.change(screen.getByTestId('referral-delegated-emails-input'), { target: { value: 'new@example.com' } });
    fireEvent.click(screen.getByTestId('referral-delegated-send-btn'));

    const sent = await screen.findByTestId('referral-delegated-result-0');
    expect(sent).toHaveAttribute('data-outcome', 'sent');
    expect(within(sent).getByText('Invite sent')).toBeInTheDocument();
    expect(screen.getByTestId('referral-delegated-code-0')).toHaveTextContent('CODE-123');
    expect(screen.getByTestId('referral-delegated-result-1')).toHaveTextContent('Already has an account');
    expect(screen.getByTestId('referral-delegated-result-2')).toHaveTextContent('Not sent: no free slots');
    expect(screen.queryByTestId('referral-delegated-code-1')).toBeNull();
    expect(screen.getByTestId('referral-delegated-emails-input')).toHaveValue('');

    fireEvent.click(screen.getByTestId('referral-delegated-code-copy-btn-0'));
    expect(h.copy).toHaveBeenCalledWith('CODE-123');

    fireEvent.click(screen.getByTestId('referral-delegated-send-more-btn'));
    expect(screen.queryByTestId('referral-delegated-results')).toBeNull();
  });

  it('shows the server message when a send is refused', async () => {
    h.assignments.mockReturnValue([PARTNER]);
    h.send.mockRejectedValue(new Error('Rate limit exceeded'));
    renderModal();
    await pickType('referral-invite-type-option-pk1');
    fireEvent.change(screen.getByTestId('referral-delegated-emails-input'), { target: { value: 'x@example.com' } });
    fireEvent.click(screen.getByTestId('referral-delegated-send-btn'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Rate limit exceeded'));
  });

  it('keeps the codes of a send that finishes after the panel unmounted', async () => {
    h.assignments.mockReturnValue([PARTNER]);
    let resolveSend: (value: unknown) => void = () => undefined;
    h.send.mockReturnValue(new Promise(resolve => (resolveSend = resolve)));
    renderModal();
    await pickType('referral-invite-type-option-pk1');
    fireEvent.change(screen.getByTestId('referral-delegated-emails-input'), { target: { value: 'new@example.com' } });
    fireEvent.click(screen.getByTestId('referral-delegated-send-btn'));
    await waitFor(() => expect(useReferralModal.getState().delegatedSending).toBe(true));

    act(() => useReferralModal.getState().close());
    expect(screen.queryByTestId('referral-delegated-panel')).toBeNull();
    await act(async () => resolveSend({ results: [{ email: 'new@example.com', outcome: 'sent', code: 'CODE-9' }] }));
    expect(useReferralModal.getState().delegatedSending).toBe(false);

    act(() => useReferralModal.getState().open({ grantPackageId: 'pk1' }));
    expect(await screen.findByTestId('referral-delegated-code-0')).toHaveTextContent('CODE-9');
  });

  it('preselects the package from open({ grantPackageId }) and falls back when it is not assigned', () => {
    h.assignments.mockReturnValue([PARTNER, OTHER]);
    useReferralModal.setState({ isOpen: false });
    renderModal();
    act(() => useReferralModal.getState().open({ grantPackageId: 'pk2' }));
    expect(screen.getByTestId('referral-invite-type-select')).toHaveTextContent('Trial group');
    expect(screen.getByTestId('referral-delegated-pending')).toHaveTextContent('0 of 3 pending');

    act(() => useReferralModal.getState().close());
    act(() => useReferralModal.getState().open({ grantPackageId: 'gone' }));
    expect(screen.getByTestId('referral-invite-type-select')).toHaveTextContent('Standard referral');
    expect(screen.getByTestId('referral-link')).toBeInTheDocument();
  });

  it('keeps open() without arguments on the standard referral', () => {
    h.assignments.mockReturnValue([PARTNER]);
    useReferralModal.setState({ isOpen: false });
    renderModal();
    act(() => useReferralModal.getState().open());
    expect(useReferralModal.getState().grantPackageId).toBeNull();
    expect(screen.getByTestId('referral-invite-type-select')).toHaveTextContent('Standard referral');
  });
});

describe('Your invites list', () => {
  beforeEach(() => h.assignments.mockReturnValue([PARTNER]));

  it('shows loading, error and empty states', () => {
    h.mine.mockReturnValue({ data: undefined, isPending: true, isError: false });
    const { unmount } = renderModal();
    expect(screen.getByTestId('referral-your-invites-loading')).toBeInTheDocument();
    unmount();

    h.mine.mockReturnValue({ data: undefined, isPending: false, isError: true });
    const second = renderModal();
    expect(screen.getByTestId('referral-your-invites-error')).toBeInTheDocument();
    second.unmount();

    h.mine.mockReturnValue({ data: [], isPending: false, isError: false });
    renderModal();
    expect(screen.getByTestId('referral-your-invites-empty')).toBeInTheDocument();
  });

  it('lists package and state chips, the admin marker, and actions only on live invites', () => {
    h.mine.mockReturnValue({
      data: [
        invite({ id: 'open1' }),
        invite({ id: 'red1', state: 'redeemed', email: 'r@example.com' }),
        invite({ id: 'adm1', sentByAdmin: true, email: 'adm@example.com' }),
        invite({ id: 'can1', state: 'cancelled', email: 'c@example.com' }),
      ],
      isPending: false,
      isError: false,
    });
    renderModal();
    expect(screen.getByTestId('referral-invite-package-open1')).toHaveTextContent('Partner prospect');
    expect(screen.getByTestId('referral-invite-state-open1')).toHaveAttribute('data-state', 'open');
    expect(screen.getByTestId('referral-invite-state-red1')).toHaveTextContent('Redeemed');
    expect(screen.getByTestId('referral-invite-by-admin-adm1')).toHaveTextContent('Sent by an admin on your behalf');
    expect(screen.queryByTestId('referral-invite-by-admin-open1')).toBeNull();
    expect(screen.getByTestId('referral-invite-cancel-btn-open1')).toBeInTheDocument();
    expect(screen.getByTestId('referral-invite-resend-btn-open1')).toBeInTheDocument();
    expect(screen.queryByTestId('referral-invite-cancel-btn-red1')).toBeNull();
    expect(screen.queryByTestId('referral-invite-resend-btn-can1')).toBeNull();
  });

  it('cancels and resends through the hooks and reports the result', () => {
    h.mine.mockReturnValue({ data: [invite({ id: 'open1' })], isPending: false, isError: false });
    h.cancel.mockImplementation((_id: string, opts: { onSuccess: () => void }) => opts.onSuccess());
    h.resend.mockImplementation((_id: string, opts: { onError: (e: unknown) => void }) =>
      opts.onError(new Error('Daily invite address limit reached. Try again tomorrow.'))
    );
    renderModal();
    fireEvent.click(screen.getByTestId('referral-invite-cancel-btn-open1'));
    expect(h.cancel).toHaveBeenCalledWith('open1', expect.any(Object));
    expect(toast.success).toHaveBeenCalledWith('Invite cancelled');
    fireEvent.click(screen.getByTestId('referral-invite-resend-btn-open1'));
    expect(h.resend).toHaveBeenCalledWith('open1', expect.any(Object));
    expect(toast.error).toHaveBeenCalledWith('Daily invite address limit reached. Try again tomorrow.');
  });
});
