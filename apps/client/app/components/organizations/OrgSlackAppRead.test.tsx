import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ReactNode } from 'react';

const mockMutateAsync = vi.fn();
const channelsState: { data?: unknown[]; isLoading: boolean; isError: boolean } = {
  data: [],
  isLoading: false,
  isError: false,
};

vi.mock('@client/app/hooks/data/useOrgSlackWorkspace', () => ({
  useGetOrgSlackAppReadChannels: () => channelsState,
  useSetOrgSlackChannelAppRead: () => ({ mutateAsync: mockMutateAsync, isPending: false }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import OrgSlackAppRead from './OrgSlackAppRead';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const renderIt = () =>
  render(
    <TestWrapper>
      <OrgSlackAppRead organizationId="org-1" />
    </TestWrapper>
  );

beforeEach(() => {
  vi.clearAllMocks();
  channelsState.data = [];
  channelsState.isLoading = false;
  channelsState.isError = false;
});

describe('OrgSlackAppRead', () => {
  it('keeps Enable disabled until the input is a channel id', () => {
    renderIt();
    const enable = screen.getByTestId('org-slack-app-read-enable-btn');
    expect(enable).toBeDisabled();

    fireEvent.change(screen.getByTestId('org-slack-app-read-channel-input'), { target: { value: 'general' } });
    expect(enable).toBeDisabled();

    fireEvent.change(screen.getByTestId('org-slack-app-read-channel-input'), { target: { value: 'C0123ABCDEF' } });
    expect(enable).not.toBeDisabled();
  });

  it('enables a channel and asks for an invite when the bot is absent', async () => {
    mockMutateAsync.mockResolvedValue({ channelId: 'C0123ABCDEF', appReadEnabled: true, botIsMember: false });
    renderIt();

    fireEvent.change(screen.getByTestId('org-slack-app-read-channel-input'), { target: { value: ' C0123ABCDEF ' } });
    fireEvent.click(screen.getByTestId('org-slack-app-read-enable-btn'));

    await waitFor(() =>
      expect(mockMutateAsync).toHaveBeenCalledWith({ channelId: 'C0123ABCDEF', appReadEnabled: true })
    );
    expect(await screen.findByTestId('org-slack-app-read-invite-hint')).toHaveTextContent('/invite');
  });

  it('lists enabled channels and disables one', async () => {
    channelsState.data = [{ channelId: 'C0123ABCDEF', appReadEnabled: true }];
    mockMutateAsync.mockResolvedValue({ channelId: 'C0123ABCDEF', appReadEnabled: false });
    renderIt();

    fireEvent.click(screen.getByTestId('org-slack-app-read-disable-C0123ABCDEF'));

    await waitFor(() =>
      expect(mockMutateAsync).toHaveBeenCalledWith({ channelId: 'C0123ABCDEF', appReadEnabled: false })
    );
  });

  it('swallows a failed save (the hook already reported it)', async () => {
    mockMutateAsync.mockRejectedValue(new Error('nope'));
    renderIt();

    fireEvent.change(screen.getByTestId('org-slack-app-read-channel-input'), { target: { value: 'C0123ABCDEF' } });
    fireEvent.click(screen.getByTestId('org-slack-app-read-enable-btn'));

    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalled());
    expect(screen.queryByTestId('org-slack-app-read-invite-hint')).not.toBeInTheDocument();
  });
});
