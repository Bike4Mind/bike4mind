import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SuspensionReasonCategory, UserDetectionLinks } from '@bike4mind/common';
import { QueryClient } from '@tanstack/react-query';
import { useUser } from '@client/app/contexts/UserContext';
import { DetectionLinkedAccountsCard } from './DetectionLinkedAccountsCard';
import { ProfileTestWrapper } from './profileTestUtils';

const STEP_UP_CANCELED = 'step-up canceled';

const mocks = vi.hoisted(() => ({
  links: vi.fn(),
  updateUser: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  post: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: { warning: mocks.toastWarning, error: mocks.toastError, success: vi.fn(), info: vi.fn() },
}));
vi.mock('@client/app/hooks/data/adminUserTimeline', () => ({ useUserDetectionLinks: () => mocks.links() }));
vi.mock('@client/app/utils/userAPICalls', () => ({ updateUserToServer: mocks.updateUser }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: mocks.post } }));
vi.mock('@client/app/utils/stepUpInterceptor', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/utils/stepUpInterceptor')>()),
  isStepUpCancelled: (error: unknown) => error instanceof Error && error.message === STEP_UP_CANCELED,
}));
vi.mock('./useOpenUserProfile', () => ({ useOpenUserProfile: () => vi.fn() }));
vi.mock('@client/app/hooks/data/settings', () => ({
  usePublicConfig: () => ({ data: { supportEmail: 'support@example.com' } }),
}));

const account = (
  id: string,
  overrides: Partial<UserDetectionLinks['accounts'][number]> = {}
): UserDetectionLinks['accounts'][number] => ({
  id,
  name: `Account ${id}`,
  email: `${id}@example.com`,
  signedUpAt: new Date('2026-11-07T00:00:00Z'),
  blocked: false,
  isBanned: false,
  balance: 400,
  spent: 1600,
  activeApiKeys: 1,
  detectionIds: ['d1'],
  sameMailbox: false,
  ...overrides,
});

const LINKS: UserDetectionLinks = {
  detections: [
    {
      id: 'd1',
      detector: 'accountCampaign',
      summary: '3 accounts linked on network and lifecycle',
      detectedAt: new Date('2026-11-08T00:00:00Z'),
      verdict: null,
      accountCount: 4,
    },
  ],
  accounts: [account('one'), account('two'), account('gone', { isBanned: true, blocked: true, activeApiKeys: 0 })],
  truncated: false,
};

const setup = (
  data: UserDetectionLinks | undefined = LINKS,
  query: { isFetching?: boolean; isError?: boolean } = {}
) => {
  const refetch = vi.fn();
  mocks.links.mockReturnValue({ data, isLoading: false, isFetching: false, isError: false, ...query, refetch });
  return { refetch, ...render(<DetectionLinkedAccountsCard userId="subject" />, { wrapper: ProfileTestWrapper }) };
};

const chooseCategory = (category: SuspensionReasonCategory = 'multiple_accounts') => {
  fireEvent.mouseDown(screen.getByTestId('suspend-linked-dialog-category-select'));
  fireEvent.click(screen.getByTestId(`suspend-linked-dialog-category-option-${category}`));
};

const UNDO_REASON = 'Undo: Abuse / automated signups';
const zeroCreditsBox = () => screen.getByTestId('suspend-linked-dialog-zero-credits-checkbox');
const confirm = () => fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));

const openDialog = () => {
  fireEvent.click(screen.getByTestId('detection-links-suspend-all-btn'));
  fireEvent.click(screen.getByTestId('suspend-linked-dialog-reason-input-preset-0'));
  chooseCategory();
};

describe('DetectionLinkedAccountsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUser.setState({ currentUser: { id: 'admin-1', isAdmin: true } as never });
    mocks.updateUser.mockResolvedValue({});
    mocks.post.mockResolvedValue({ data: { locked: [], review: [] } });
  });

  it('renders nothing when no cohort detection names the user', () => {
    const { container } = setup({ detections: [], accounts: [], truncated: false });
    expect(container).toBeEmptyDOMElement();
  });

  it('shows an account linked only by its mailbox with a Same mailbox badge and no email', () => {
    setup({
      detections: [],
      accounts: [account('alias', { name: null, email: null, detectionIds: [], sameMailbox: true })],
      truncated: false,
    });
    expect(screen.queryByTestId('detection-links-detections')).not.toBeInTheDocument();
    const row = screen.getByTestId('detection-links-row-alias');
    expect(within(row).getByTestId('detection-links-same-mailbox-alias')).toHaveTextContent('Same mailbox');
    expect(within(row).getByTestId('detection-links-account-link')).toHaveTextContent('alias');
    expect(row).not.toHaveTextContent('@');
  });

  it('badges only the accounts that share the mailbox', () => {
    setup({ ...LINKS, accounts: [account('one', { sameMailbox: true }), account('two')] });
    expect(screen.getByTestId('detection-links-same-mailbox-one')).toBeInTheDocument();
    expect(screen.queryByTestId('detection-links-same-mailbox-two')).not.toBeInTheDocument();
  });

  it('lists linked accounts with spend, balance and live keys, and the detection that links them', () => {
    setup();
    expect(screen.getByTestId('detection-links-detections')).toHaveTextContent('Account campaign');
    expect(screen.getByTestId('detection-links-detections')).toHaveTextContent('Unreviewed');
    const row = screen.getByTestId('detection-links-row-one');
    expect(row).toHaveTextContent('1,600');
    expect(row).toHaveTextContent('400');
    expect(screen.getByTestId('detection-links-row-gone')).toHaveTextContent('Suspended');
    expect(screen.getByTestId('detection-links-suspend-all-btn')).toHaveTextContent('Suspend all linked (2)');
  });

  it('confirms once, listing the accounts, then suspends each active one through the single-account path', async () => {
    setup();
    openDialog();
    const list = screen.getByTestId('suspend-linked-dialog-accounts');
    expect(within(list).getByText('Account one')).toBeInTheDocument();
    expect(within(list).getByText('Account two')).toBeInTheDocument();
    expect(within(list).queryByText('Account gone')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));

    await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(2));
    expect(mocks.updateUser).toHaveBeenNthCalledWith(1, 'one', {
      isBanned: true,
      statusChangeReason: 'Abuse / automated signups',
      suspensionReasonCategory: 'multiple_accounts',
      deferLinkPropagation: true,
      currentCredits: 0,
      creditReason: 'Abuse / automated signups',
    });
    expect(mocks.updateUser).toHaveBeenNthCalledWith(2, 'two', {
      isBanned: true,
      statusChangeReason: 'Abuse / automated signups',
      suspensionReasonCategory: 'multiple_accounts',
      deferLinkPropagation: true,
      currentCredits: 0,
      creditReason: 'Abuse / automated signups',
    });
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('2 linked accounts suspended.');
    // One linked-account check for the whole action, not one per account.
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.post).toHaveBeenCalledWith('/api/admin/users/linked-suspend-propagation', {
      userIds: ['one', 'two'],
    });
  });

  it('cannot suspend until the reason shown to the user is chosen, and previews what they see', () => {
    setup();
    fireEvent.click(screen.getByTestId('detection-links-suspend-all-btn'));
    fireEvent.click(screen.getByTestId('suspend-linked-dialog-reason-input-preset-0'));
    expect(screen.getByTestId('suspend-linked-dialog-confirm-btn')).toBeDisabled();

    chooseCategory();

    expect(screen.getByTestId('suspend-linked-dialog-confirm-btn')).toBeEnabled();
    expect(screen.getByTestId('suspend-linked-dialog-category-preview')).toHaveTextContent(
      'using multiple accounts to obtain free credits'
    );
  });

  it('undoes by reinstating each account as an undo, so the suspend grades are removed rather than flipped', async () => {
    setup();
    openDialog();
    fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));
    await screen.findByTestId('undo-toast-message');

    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));

    await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(4));
    for (const id of ['one', 'two']) {
      expect(mocks.updateUser).toHaveBeenCalledWith(id, {
        isBanned: false,
        statusChangeReason: 'Undo: Abuse / automated signups',
        undoSuspension: true,
      });
    }
  });

  it('keeps Undo open on a failed reinstate and retries only that account', async () => {
    setup();
    openDialog();
    fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));
    await screen.findByTestId('undo-toast-message');
    mocks.updateUser.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('network'));

    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));

    expect(await screen.findByTestId('undo-toast-error')).toHaveTextContent(
      '1 of 2 accounts were not reinstated. Undo again to retry them.'
    );
    expect(screen.getByTestId('undo-toast')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('undo-toast-undo-btn')).toBeEnabled());

    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));

    await waitFor(() => expect(screen.queryByTestId('undo-toast')).not.toBeInTheDocument());
    expect(mocks.updateUser).toHaveBeenCalledTimes(5);
    expect(mocks.updateUser).toHaveBeenLastCalledWith('two', {
      isBanned: false,
      statusChangeReason: 'Undo: Abuse / automated signups',
      undoSuspension: true,
    });
  });

  it('stops at Cancel, then still refreshes, alerts once and offers Undo for the accounts already sent', async () => {
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    let resolveSuspend!: (value: object) => void;
    mocks.updateUser.mockReturnValueOnce(
      new Promise(resolve => {
        resolveSuspend = resolve;
      })
    );
    setup();
    openDialog();
    fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));
    await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('suspend-linked-dialog-cancel-btn'));
    expect(screen.queryByTestId('suspend-linked-dialog')).not.toBeInTheDocument();
    expect(mocks.post).not.toHaveBeenCalled();

    await act(async () => resolveSuspend({}));

    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent(
      'Canceled: 1 of 2 linked accounts were suspended before you canceled.'
    );
    // The account not yet sent when the admin canceled is left alone.
    expect(mocks.updateUser).toHaveBeenCalledTimes(1);
    expect(mocks.updateUser).toHaveBeenCalledWith('one', expect.objectContaining({ isBanned: true }));
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.post).toHaveBeenCalledWith('/api/admin/users/linked-suspend-propagation', { userIds: ['one'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] });
    expect(mocks.toastError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(2));
    expect(mocks.updateUser).toHaveBeenLastCalledWith('one', expect.objectContaining({ isBanned: false }));
    invalidate.mockRestore();
  });

  it('words a one-account run in the singular', () => {
    setup({ ...LINKS, accounts: [account('one')] });
    openDialog();
    expect(screen.getByText('Suspend 1 linked account?')).toBeInTheDocument();
    expect(screen.getByTestId('suspend-linked-dialog-confirm-btn')).toHaveTextContent(/^Suspend 1 account$/);
  });

  it('keeps the dialog open on a partial failure and retries only the accounts that failed', async () => {
    mocks.updateUser.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('network'));
    setup();
    openDialog();

    fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(screen.getByTestId('suspend-linked-dialog')).toBeInTheDocument();
    expect(mocks.post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));

    await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(3));
    expect(mocks.updateUser).toHaveBeenLastCalledWith('two', expect.objectContaining({ isBanned: true }));
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('2 linked accounts suspended.');
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.post).toHaveBeenCalledWith('/api/admin/users/linked-suspend-propagation', {
      userIds: ['one', 'two'],
    });
  });

  it('still sends one linked-account check when the admin closes after a partial failure', async () => {
    mocks.updateUser.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('network'));
    setup();
    openDialog();
    fireEvent.click(screen.getByTestId('suspend-linked-dialog-confirm-btn'));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('suspend-linked-dialog-cancel-btn'));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post).toHaveBeenCalledWith('/api/admin/users/linked-suspend-propagation', { userIds: ['one'] });
  });

  describe('Also set credits to 0', () => {
    it('sits below the account list and above Reason, and lists each balance', () => {
      setup({ ...LINKS, accounts: [account('one', { spent: 0, balance: 1000 }), account('two', { balance: 1 })] });
      openDialog();
      const list = screen.getByTestId('suspend-linked-dialog-accounts');
      expect(list).toHaveTextContent('0 spent, 1,000 credits, 1 key');
      expect(list).toHaveTextContent('1,600 spent, 1 credit, 1 key');
      const follows = (first: Element, second: Element) =>
        !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
      expect(follows(list, zeroCreditsBox())).toBe(true);
      expect(follows(zeroCreditsBox(), screen.getByTestId('suspend-linked-dialog-reason-input-preset-0'))).toBe(true);
    });

    it.each<[SuspensionReasonCategory, boolean]>([
      ['multiple_accounts', true],
      ['automated_misuse', true],
      ['payment_fraud', false],
      ['prohibited_content', false],
      ['terms_violation', false],
    ])('defaults for %s to ticked: %s', (category, ticked) => {
      setup();
      fireEvent.click(screen.getByTestId('detection-links-suspend-all-btn'));
      expect(zeroCreditsBox()).not.toBeChecked();
      chooseCategory(category);
      expect((zeroCreditsBox() as HTMLInputElement).checked).toBe(ticked);
    });

    it('follows the reason until the admin touches the box, then keeps their choice', () => {
      setup();
      openDialog();
      chooseCategory('payment_fraud');
      expect(zeroCreditsBox()).not.toBeChecked();
      chooseCategory('automated_misuse');
      expect(zeroCreditsBox()).toBeChecked();

      fireEvent.click(zeroCreditsBox());
      chooseCategory('multiple_accounts');
      expect(zeroCreditsBox()).not.toBeChecked();
    });

    it('totals only positive balances, and shows no helper line when there are none', () => {
      const { unmount } = setup({
        ...LINKS,
        accounts: [
          account('one', { balance: 1000 }),
          account('two', { balance: 250 }),
          account('owes', { balance: -5 }),
        ],
      });
      openDialog();
      expect(screen.getByTestId('suspend-linked-dialog-zero-credits-helper')).toHaveTextContent(
        /^Removes 1,250 credits across 2 accounts\.$/
      );
      unmount();

      setup({ ...LINKS, accounts: [account('one', { balance: 0 })] });
      openDialog();
      expect(zeroCreditsBox()).toBeInTheDocument();
      expect(screen.queryByTestId('suspend-linked-dialog-zero-credits-helper')).not.toBeInTheDocument();
    });

    it('is disabled and unticked for an admin who may not change credits, and leaves the balances alone', async () => {
      useUser.setState({
        currentUser: { id: 'delegate-1', isAdmin: false, adminPermissions: ['users:moderate'] } as never,
      });
      setup();
      openDialog();
      expect(zeroCreditsBox()).toBeDisabled();
      expect(zeroCreditsBox()).not.toBeChecked();
      expect(screen.getByTestId('suspend-linked-dialog-zero-credits-helper')).toHaveTextContent(
        'Only full administrators can change credits while suspending.'
      );

      confirm();

      await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(2));
      for (const [, update] of mocks.updateUser.mock.calls) expect(update).not.toHaveProperty('currentCredits');
    });

    it('sends no credit change when unticked, nor for an account without a positive balance', async () => {
      const accounts = [account('one'), account('empty', { balance: 0 }), account('owes', { balance: -5 })];
      setup({ ...LINKS, accounts });
      openDialog();
      confirm();
      await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(3));
      expect(mocks.updateUser.mock.calls.map(([id, update]) => [id, 'currentCredits' in update])).toEqual([
        ['one', true],
        ['empty', false],
        ['owes', false],
      ]);
      mocks.updateUser.mockClear();
      await waitFor(() => expect(screen.queryByTestId('suspend-linked-dialog')).not.toBeInTheDocument());

      openDialog();
      fireEvent.click(zeroCreditsBox());
      confirm();
      await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(3));
      for (const [, update] of mocks.updateUser.mock.calls) expect(update).not.toHaveProperty('currentCredits');
    });

    it('undo gives back exactly the credits the server removed from each account', async () => {
      // The second balance moved after it was listed: the server's figure wins over the listed 400.
      mocks.updateUser
        .mockResolvedValueOnce({ appliedCreditDelta: -400 })
        .mockResolvedValueOnce({ appliedCreditDelta: -250 });
      setup();
      openDialog();
      confirm();
      await screen.findByTestId('undo-toast-message');

      fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));

      await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(6));
      const reinstate = { isBanned: false, statusChangeReason: UNDO_REASON, undoSuspension: true };
      expect(mocks.updateUser.mock.calls.slice(2)).toEqual([
        ['one', reinstate],
        ['one', { creditDelta: 400, creditReason: UNDO_REASON }],
        ['two', reinstate],
        ['two', { creditDelta: 250, creditReason: UNDO_REASON }],
      ]);
      await waitFor(() => expect(screen.queryByTestId('undo-toast')).not.toBeInTheDocument());
      expect(mocks.toastWarning).not.toHaveBeenCalled();
    });

    /** Suspends both accounts removing 123,456 and 400 credits, then answers the undo requests with `respond`. */
    const undoWith = async (respond: (id: string, update: { creditDelta?: number }) => Promise<unknown>) => {
      mocks.updateUser
        .mockResolvedValueOnce({ appliedCreditDelta: -123_456 })
        .mockResolvedValueOnce({ appliedCreditDelta: -400 });
      setup();
      openDialog();
      confirm();
      await screen.findByTestId('undo-toast-message');
      mocks.updateUser.mockClear();
      mocks.updateUser.mockImplementation(respond);
      fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    };

    it('undo still reinstates every account when a give-back is refused, and says how to finish', async () => {
      await undoWith(async (_id, update) => {
        if ((update.creditDelta ?? 0) > 100_000) throw new Error('refused');
        return {};
      });

      await waitFor(() =>
        expect(mocks.toastWarning).toHaveBeenCalledWith(
          'Account one was reinstated, but its 123,456 credits were not given back. Give them back with Adjust credits.',
          { duration: Infinity }
        )
      );
      expect(mocks.toastError).toHaveBeenCalledWith('The credits were not saved.');
      expect(mocks.updateUser.mock.calls.map(([id, update]) => [id, update.isBanned, update.creditDelta])).toEqual([
        ['one', false, undefined],
        ['one', undefined, 123_456],
        ['two', false, undefined],
        ['two', undefined, 400],
      ]);
      await waitFor(() => expect(screen.queryByTestId('undo-toast')).not.toBeInTheDocument());
    });

    it('names every account whose credits were not given back in one warning', async () => {
      await undoWith(async (_id, update) => {
        if (update.creditDelta) throw new Error('refused');
        return {};
      });
      await waitFor(() =>
        expect(mocks.toastWarning).toHaveBeenCalledWith(
          '2 accounts were reinstated, but their credits were not given back: Account one (123,456), Account two (400). Give them back with Adjust credits on each account.',
          { duration: Infinity }
        )
      );
      expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['fails', () => new Error('network')],
      ['is canceled at step-up', () => new Error(STEP_UP_CANCELED)],
    ])('a retry after a reinstate %s never gives the same credits back twice', async (_case, makeError) => {
      let rejectTwo = true;
      await undoWith(async id => {
        if (id === 'two' && rejectTwo) throw makeError();
        return {};
      });
      await screen.findByTestId('undo-toast-error');
      rejectTwo = false;
      mocks.updateUser.mockClear();

      fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));

      await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(2));
      expect(mocks.updateUser.mock.calls.map(([id]) => id)).toEqual(['two', 'two']);
      expect(mocks.updateUser).toHaveBeenLastCalledWith('two', { creditDelta: 400, creditReason: UNDO_REASON });
    });

    it('undo still restores credits removed before a partial failure was retried', async () => {
      mocks.updateUser
        .mockResolvedValueOnce({ appliedCreditDelta: -400 })
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce({ appliedCreditDelta: -300 });
      setup();
      openDialog();
      confirm();
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
      expect(screen.getByTestId('suspend-linked-dialog-zero-credits-helper')).toHaveTextContent(
        'Removes 400 credits across 1 account.'
      );
      await waitFor(() => expect(screen.getByTestId('suspend-linked-dialog-confirm-btn')).toBeEnabled());
      confirm();
      await screen.findByTestId('undo-toast-message');

      fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));

      await waitFor(() => expect(mocks.updateUser).toHaveBeenCalledTimes(7));
      expect(mocks.updateUser).toHaveBeenNthCalledWith(5, 'one', expect.objectContaining({ creditDelta: 400 }));
      expect(mocks.updateUser).toHaveBeenNthCalledWith(7, 'two', expect.objectContaining({ creditDelta: 300 }));
    });

    it('reads the balances again on open and holds the confirm until they arrive', () => {
      const { refetch, unmount } = setup(LINKS, { isFetching: true });
      // Reason and category are filled in, so the read in flight is the only thing left holding the confirm.
      openDialog();
      expect(refetch).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('suspend-linked-dialog-confirm-btn')).toBeDisabled();
      unmount();

      setup();
      openDialog();
      expect(screen.getByTestId('suspend-linked-dialog-confirm-btn')).toBeEnabled();
    });

    it('blocks only the credit removal when the balances could not be read again', () => {
      setup(LINKS, { isError: true });
      openDialog();
      expect(screen.getByTestId('suspend-linked-dialog-hint')).toHaveTextContent(
        'The current balance could not be loaded.'
      );
      fireEvent.click(zeroCreditsBox());
      expect(screen.getByTestId('suspend-linked-dialog-confirm-btn')).toBeEnabled();
    });
  });
});
