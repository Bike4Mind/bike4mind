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
const renderAttribution = (replies = 1) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>
        {Array.from({ length: replies }, (_, i) => (
          <AgentAttribution key={i} agentIds={['a1']} sessionId="s1" />
        ))}
      </CssVarsProvider>
    </QueryClientProvider>
  );
const failure = (status: number) => ({ isAxiosError: true, response: { status } });

const serve = (status: number, attached: Array<{ id: string; name: string }> = []) =>
  get.mockImplementation((url: string) =>
    url === '/api/sessions/s1/agents'
      ? Promise.resolve({ data: { agents: attached } })
      : Promise.reject(failure(status))
  );

beforeEach(() => {
  get.mockReset();
});

describe('reply agent attribution when the agent cannot be loaded', () => {
  it.each([403, 404])('says the agent cannot be viewed on a %i', async status => {
    serve(status);
    renderAttribution();

    expect(await screen.findByTestId('reply-agent-no-access-chip')).toHaveTextContent("An agent you can't view");
  });

  it('names the agent from the session attached agents, fetched once for all replies', async () => {
    serve(404, [{ id: 'a1', name: 'Research Helper' }]);
    renderAttribution(2);

    expect(await screen.findAllByText('Research Helper')).toHaveLength(2);
    expect(screen.queryByTestId('reply-agent-no-access-chip')).toBeNull();
    expect(get.mock.calls.filter(([url]) => url === '/api/sessions/s1/agents')).toHaveLength(1);
  });

  it('claims nothing about access on another failure', async () => {
    serve(500);
    renderAttribution();

    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByTestId('reply-agent-no-access-chip')).toBeNull();
  });
});
