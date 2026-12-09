import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  index: 0,
  setIndex: vi.fn(),
  inbox: [] as unknown[],
  invites: [] as unknown[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('@client/app/contexts/InboxContext', () => ({
  useInbox: () => ({ inboxIndex: h.index, setInboxIndex: h.setIndex }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'me', email: 'member@example.com' } }),
}));
vi.mock('@client/app/hooks/data/inbox', () => ({ useGetInbox: () => ({ data: h.inbox }) }));
vi.mock('@client/app/hooks/data/invites', () => ({ useGetUserInvites: () => ({ data: h.invites }) }));
vi.mock('./Messages', () => ({ default: () => <div data-testid="messages-panel" /> }));
vi.mock('./Invites', () => ({ default: () => <div data-testid="invites-panel" /> }));
vi.mock('@client/app/components/feedback/FeedbackRollupView', () => ({
  default: ({ from, to, showHeading }: { from: string; to: string; showHeading?: boolean }) => (
    <div data-testid="feedback-panel" data-show-heading={String(showHeading)}>{`${from}|${to}`}</div>
  ),
}));
vi.mock('@client/app/utils/feedbackRollupWindow', () => ({
  defaultFeedbackRollupWindow: () => ({ from: 'F', to: 'T' }),
}));

import InboxTabs from './InboxTabs';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderTabs = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <InboxTabs />
    </CssVarsProvider>
  );

describe('InboxTabs', () => {
  beforeEach(() => {
    h.index = 0;
    h.setIndex.mockClear();
    h.inbox = [];
    h.invites = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows Messages first, unchanged', () => {
    renderTabs();
    expect(screen.getByTestId('inbox-tab-messages')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('messages-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('feedback-panel')).not.toBeInTheDocument();
  });

  it('selects the feedback tab and lazy-loads the rollup with the default window, under the tab label only', async () => {
    // React throttles revealing a resolved Suspense boundary by 300ms; fake timers skip that wait.
    vi.useFakeTimers();
    h.index = 2;
    renderTabs();
    expect(screen.getByTestId('inbox-tab-feedback')).toHaveAttribute('aria-selected', 'true');
    await act(() => vi.advanceTimersByTimeAsync(300));
    const panel = screen.getByTestId('feedback-panel');
    expect(panel).toHaveTextContent('F|T');
    expect(panel).toHaveAttribute('data-show-heading', 'false');
  });

  it.each(['inbox-tab-messages', 'inbox-tab-invites', 'inbox-tab-feedback'])(
    'stacks the icon above the label in %s and sizes it from an equal share, never below its longest word',
    testId => {
      renderTabs();
      const style = getComputedStyle(screen.getByTestId(testId));
      expect(style.flexDirection).toBe('column');
      expect(style.justifyContent).toBe('flex-start');
      expect(style.flexGrow).toBe('1');
      expect(style.flexShrink).toBe('1');
      expect(style.flexBasis).toBe('0%');
      expect(style.minWidth).toBe('min-content');
      expect(style.minHeight).toBe('48px');
    }
  );

  it('shows the unread and pending badges only when there is something to show', () => {
    const badgeOf = (testId: string) => screen.getByTestId(testId).querySelector('.MuiBadge-badge');
    const { unmount } = renderTabs();
    expect(badgeOf('inbox-tab-messages')).toHaveClass('MuiBadge-invisible');
    expect(badgeOf('inbox-tab-invites')).toHaveClass('MuiBadge-invisible');
    unmount();

    h.inbox = [{ userId: 'SYSTEM', readAt: null }];
    h.invites = [{ recipients: { pending: ['member@example.com'] } }];
    renderTabs();
    expect(badgeOf('inbox-tab-messages')).not.toHaveClass('MuiBadge-invisible');
    expect(badgeOf('inbox-tab-invites')).not.toHaveClass('MuiBadge-invisible');
  });

  it('keeps the tab row scrollable as a last resort instead of letting tabs overlap', () => {
    renderTabs();
    const style = getComputedStyle(screen.getByRole('tablist'));
    expect(style.overflowX).toBe('auto');
    expect(style.flexWrap).toBe('nowrap');
  });

  it('switches to Your feedback on click', () => {
    renderTabs();
    fireEvent.click(screen.getByTestId('inbox-tab-feedback'));
    expect(h.setIndex).toHaveBeenCalledWith(2);
  });
});
