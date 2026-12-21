import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { FeedbackStatus, FeedbackType, type PromptMeta } from '@bike4mind/common';
import type { IExtendedFeedbackDocument } from './types';

const mocks = vi.hoisted(() => ({
  getFeedbackRoutingFromServer: vi.fn(),
  updateFeedbackAssigneeOnServer: vi.fn(),
}));
vi.mock('@client/app/utils/feedbackAPICalls', () => mocks);

import { FeedbackOwnerControl } from './FeedbackRouting';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderControl = (record: IExtendedFeedbackDocument) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <FeedbackOwnerControl record={record} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
};

const record = (overrides: Partial<IExtendedFeedbackDocument> = {}): IExtendedFeedbackDocument => ({
  id: 'fb-1',
  _id: 'fb-1',
  userId: 'user-1',
  status: FeedbackStatus.New,
  username: 'reporter',
  userEmail: 'reporter@example.com',
  customerService: '',
  organization: '',
  type: FeedbackType.BUG,
  promptMeta: {} as unknown as PromptMeta,
  subject: 'product',
  contentStored: true,
  createdAt: new Date('2024-01-01T00:00:00.000Z'),
  updatedAt: new Date('2024-01-01T00:00:00.000Z'),
  ...overrides,
});

describe('FeedbackOwnerControl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getFeedbackRoutingFromServer.mockResolvedValue({
      teams: [
        {
          id: 't1',
          name: 'Bugs',
          isTriage: true,
          escalationHours: { remind: 24, team: 48, triage: 72 },
          members: [
            { userId: 'a1', away: false, label: 'Alpha' },
            { userId: 'b2', away: false, label: 'Bravo' },
          ],
        },
      ],
      rules: [],
    });
    mocks.updateFeedbackAssigneeOnServer.mockResolvedValue(undefined);
  });

  it('reassigns to the picked staff member', async () => {
    renderControl(record({ assigneeId: 'a1' }));
    const select = screen.getByTestId('feedback-detail-owner-select');
    await waitFor(() => expect(select).toHaveTextContent('Alpha'));
    await userEvent.click(select);
    await userEvent.click(await screen.findByRole('option', { name: 'Bravo' }));
    await waitFor(() => expect(mocks.updateFeedbackAssigneeOnServer).toHaveBeenCalledWith('fb-1', 'b2'));
  });

  it('shows the escalation step once one was sent', () => {
    renderControl(record({ assigneeId: 'a1', escalationLevel: 2 }));
    expect(screen.getByTestId('feedback-escalation-chip')).toHaveTextContent('Team pinged');
  });
});
