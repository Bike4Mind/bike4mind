import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const { review, flaggedMessage, update, currentUser } = vi.hoisted(() => ({
  review: vi.fn(),
  flaggedMessage: vi.fn(),
  update: vi.fn(),
  currentUser: { current: { id: 'admin1', isAdmin: true } as Record<string, unknown> },
}));

vi.mock('@client/app/hooks/data/textModerationReview', () => ({
  TEXT_MODERATION_REVIEW_QUERY_KEY: ['admin-text-moderation-review'],
  useTextModerationReview: () => review(),
  useFlaggedMessage: (...args: unknown[]) => flaggedMessage(...args),
}));
vi.mock('./Users/Profile/actions/useAdminUserUpdate', () => ({ useAdminUserUpdate: () => update }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: currentUser.current }) }));

import { TextModerationReviewTab } from './TextModerationReviewTab';

const appTheme = extendTheme({ ...getThemeConfig() });

const hit = (categories: string[], questId?: string) => ({
  at: new Date().toISOString(),
  categories,
  source: 'openai',
  questId,
});
const row = (id: string, status: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `User ${id}`,
  email: `${id}@example.test`,
  createdAt: null,
  hasUnreviewedSevereHit: false,
  hasUnreviewedWelfareHit: false,
  moderation: { status, hitCount: 1, lastHitAt: null, hits: [hit(['violence'])], ...overrides },
});

const renderTab = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <TextModerationReviewTab />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return { invalidate };
};

const loaded = (users: unknown[]) =>
  review.mockReturnValue({ data: users, isPending: false, error: null, refetch: vi.fn() });

const decide = (id: string, decision: string) => {
  fireEvent.click(screen.getByTestId(`text-moderation-row-actions-${id}`));
  fireEvent.click(screen.getByTestId(`text-moderation-row-${decision}-${id}`));
};

beforeEach(() => {
  review.mockReset();
  flaggedMessage.mockReset().mockReturnValue({ data: undefined, isPending: true, error: null, refetch: vi.fn() });
  update.mockReset().mockResolvedValue(undefined);
  currentUser.current = { id: 'admin1', isAdmin: true };
});

describe('TextModerationReviewTab', () => {
  it('sends the decision with its reason, then refreshes the list and closes the dialog', async () => {
    loaded([row('u1', 'suspend_pending')]);
    const { invalidate } = renderTab();

    decide('u1', 'suspended');
    fireEvent.click(screen.getByTestId('text-moderation-suspended-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('text-moderation-suspended-dialog-confirm-btn'));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith({
      moderationStatus: 'suspended',
      statusChangeReason: expect.any(String),
    });
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin-text-moderation-review'] }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'action-counts'] });
    await waitFor(() => expect(screen.queryByTestId('text-moderation-suspended-dialog')).not.toBeInTheDocument());
  });

  it('keeps the dialog open and does not refresh when the update is rejected', async () => {
    update.mockRejectedValue(new Error('nope'));
    loaded([row('u1', 'suspend_pending')]);
    const { invalidate } = renderTab();

    decide('u1', 'throttled');
    fireEvent.click(screen.getByTestId('text-moderation-throttled-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('text-moderation-throttled-dialog-confirm-btn'));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('text-moderation-throttled-dialog')).toBeInTheDocument();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('shows Retry on a load error and refetches', () => {
    const refetch = vi.fn();
    review.mockReturnValue({ data: undefined, isPending: false, error: new Error('x'), refetch });
    renderTab();

    expect(screen.getByText("Couldn't load the review list.")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(refetch).toHaveBeenCalled();
  });

  it('offers Return to active to an active user with an unreviewed severe hit', () => {
    loaded([{ ...row('u1', 'active', { hits: [hit(['sexual/minors'])] }), hasUnreviewedSevereHit: true }]);
    renderTab();

    expect(screen.getByText('Severe category')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('text-moderation-row-actions-u1'));
    expect(screen.getByTestId('text-moderation-row-active-u1')).toBeInTheDocument();
  });

  it('marks an active user with an unreviewed self-harm hit as Welfare and offers Return to active', () => {
    loaded([{ ...row('u1', 'active', { hits: [hit(['self-harm/instructions'])] }), hasUnreviewedWelfareHit: true }]);
    renderTab();

    expect(screen.getByText('Welfare')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('text-moderation-row-actions-u1'));
    expect(screen.getByTestId('text-moderation-row-active-u1')).toBeInTheDocument();
  });

  it('hides Return to active from an active user with no severe hit, and offers no actions on a suspended one', () => {
    loaded([row('u1', 'active'), row('u2', 'suspended')]);
    renderTab();

    fireEvent.click(screen.getByTestId('text-moderation-row-actions-u1'));
    expect(screen.queryByTestId('text-moderation-row-active-u1')).not.toBeInTheDocument();
    expect(screen.getByTestId('text-moderation-row-throttled-u1')).toBeInTheDocument();
  });

  it('disables the row menu without users:moderate', () => {
    currentUser.current = { id: 'reader', isAdmin: false, adminPermissions: ['support:read'] };
    loaded([row('u1', 'throttled')]);
    renderTab();

    expect(screen.getByTestId('text-moderation-row-actions-u1')).toBeDisabled();
  });

  it('shows the empty state with no users', () => {
    loaded([]);
    renderTab();

    expect(screen.getByText('No users need review')).toBeInTheDocument();
  });
});

describe('TextModerationReviewTab - view flagged message', () => {
  const flaggedRow = () => row('u1', 'throttled', { hits: [hit(['violence'], 'q1'), hit(['hate'])] });
  const viewButton = (questId: string) => screen.queryByTestId(`text-moderation-view-message-btn-${questId}`);

  it('offers the control only on hits that name a quest', () => {
    loaded([flaggedRow()]);
    renderTab();

    expect(viewButton('q1')).toBeInTheDocument();
    expect(screen.getAllByText('View flagged message')).toHaveLength(1);
  });

  it('offers it to a support:read delegate', () => {
    currentUser.current = { id: 'reader', isAdmin: false, adminPermissions: ['support:read'] };
    loaded([flaggedRow()]);
    renderTab();

    expect(viewButton('q1')).toBeInTheDocument();
  });

  it('hides it from a delegate holding only users:moderate', () => {
    currentUser.current = { id: 'mod', isAdmin: false, adminPermissions: ['users:moderate'] };
    loaded([flaggedRow()]);
    renderTab();

    expect(viewButton('q1')).not.toBeInTheDocument();
    expect(screen.queryByText('View flagged message')).not.toBeInTheDocument();
  });

  it('asks for a support case before reading, then shows the prompt and reply', () => {
    loaded([flaggedRow()]);
    renderTab();

    fireEvent.click(viewButton('q1')!);
    expect(screen.getByTestId('text-moderation-message-dialog')).toBeInTheDocument();
    expect(flaggedMessage).toHaveBeenLastCalledWith('u1', 'q1', null);
    expect(screen.getByTestId('text-moderation-message-open-btn')).toBeDisabled();

    flaggedMessage.mockReturnValue({
      data: { sessionId: 's1', message: { id: 'q1', prompt: 'the flagged prompt', reply: 'the reply' } },
      isPending: false,
      error: null,
      refetch: vi.fn(),
    });
    fireEvent.change(screen.getByTestId('text-moderation-message-case-input'), { target: { value: ' CASE-7 ' } });
    fireEvent.click(screen.getByTestId('text-moderation-message-open-btn'));

    expect(flaggedMessage).toHaveBeenLastCalledWith('u1', 'q1', 'CASE-7');
    expect(screen.getByText('the flagged prompt')).toBeInTheDocument();
    expect(screen.getByText('the reply')).toBeInTheDocument();
  });

  it('says so when the message no longer exists', () => {
    loaded([flaggedRow()]);
    renderTab();

    fireEvent.click(viewButton('q1')!);
    flaggedMessage.mockReturnValue({
      data: undefined,
      isPending: false,
      error: { isAxiosError: true, response: { status: 404 } },
      refetch: vi.fn(),
    });
    fireEvent.change(screen.getByTestId('text-moderation-message-case-input'), { target: { value: 'CASE-7' } });
    fireEvent.click(screen.getByTestId('text-moderation-message-open-btn'));

    expect(screen.getByTestId('text-moderation-message-gone')).toBeInTheDocument();
    expect(screen.queryByTestId('text-moderation-message')).not.toBeInTheDocument();
  });
});
