import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IAgent } from '@bike4mind/common';

vi.mock('@client/app/hooks/data/agentProactiveMessaging', () => ({
  useGetAgentProactiveConfig: () => ({
    data: undefined,
    isLoading: false,
    isError: true,
    error: { isAxiosError: true, response: { status: 404, data: { error: 'Agent not found' } } },
  }),
  useUpdateAgentProactiveConfig: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import AgentProactiveMessagingModal from './AgentProactiveMessagingModal';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('AgentProactiveMessagingModal load failure', () => {
  it('shows the failure and offers no default values to save', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <AgentProactiveMessagingModal
          open
          onClose={vi.fn()}
          sessionId="s1"
          agent={{ id: 'a1', name: 'Alpha' } as unknown as IAgent}
        />
      </CssVarsProvider>
    );

    expect(screen.getByTestId('proactive-messaging-load-error')).toHaveTextContent('Agent not found');
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
  });
});
