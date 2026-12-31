import type { IKeepCommandRequestAction, IMessageDataToClient } from '@bike4mind/common';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { getThemeConfig } from '@client/app/utils/themes';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HudDashboard from './HudDashboard';

const { sendJsonMessage, subscribeToAction } = vi.hoisted(() => ({
  sendJsonMessage: vi.fn<(action: IKeepCommandRequestAction) => void>(),
  subscribeToAction: vi.fn(
    (_action: string, _callback: (message: IMessageDataToClient) => Promise<void>) => () => undefined
  ),
}));

vi.mock('@client/app/contexts/WebsocketContext', async () => {
  const { ReadyState } = await import('react-use-websocket');
  return {
    ReadyState,
    useWebsocket: () => ({ sendJsonMessage, subscribeToAction, readyState: ReadyState.OPEN }),
  };
});

const theme = extendTheme({ ...getThemeConfig() });

describe('Keep command refusals in the HUD', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { error: 'Rate limit exceeded. Try again in 42 seconds.', retryAfter: 42 },
    { error: 'Authentication failed. Sign in again and retry.' },
  ])('displays "$error" and clears the pending command', async refusal => {
    render(
      <CssVarsProvider theme={theme}>
        <HudDashboard />
      </CssVarsProvider>
    );

    const pathInput = within(screen.getByTestId('keep-path-input')).getByRole('textbox');
    const readButton = screen.getByTestId('keep-read-file-btn');
    fireEvent.change(pathInput, { target: { value: 'notes.txt' } });
    fireEvent.click(readButton);
    expect(readButton).toBeDisabled();

    const [request] = sendJsonMessage.mock.calls[0];
    const [action, onResult] = subscribeToAction.mock.calls[0];
    expect(action).toBe('keep_command_result');
    await act(async () => {
      await onResult({ action: 'keep_command_result', requestId: request.requestId, success: false, ...refusal });
    });

    expect(within(screen.getByTestId('keep-result-display')).getByText(`Error: ${refusal.error}`)).toBeInTheDocument();
    expect(screen.getByTestId('keep-activity-feed')).toHaveTextContent(refusal.error);
    expect(readButton).toBeEnabled();
  });
});
