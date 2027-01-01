import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '../../utils/themes';

const get = vi.hoisted(() => vi.fn());
vi.mock('@client/app/contexts/ApiContext', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: { get },
}));

import { AgentAttribution } from './PromptReplies';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderAttribution = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>
        <AgentAttribution agentIds={['a1']} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
const failure = (status: number) => ({ isAxiosError: true, response: { status } });

beforeEach(() => {
  get.mockReset();
});

describe('reply agent attribution when the agent cannot be loaded', () => {
  it.each([403, 404])('says access is gone on a %i', async status => {
    get.mockRejectedValue(failure(status));
    renderAttribution();

    expect(await screen.findByTestId('reply-agent-no-access-chip')).toHaveTextContent(
      'An agent you no longer have access to'
    );
  });

  it('claims nothing about access on another failure', async () => {
    get.mockRejectedValue(failure(500));
    renderAttribution();

    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByTestId('reply-agent-no-access-chip')).toBeNull();
  });
});
