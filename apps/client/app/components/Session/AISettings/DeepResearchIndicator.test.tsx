import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const mockSetState = vi.fn();
let mockTools: string[] = [];
let mockLive = false;
let mockCompact = false;

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: Object.assign((selector: (s: Record<string, unknown>) => unknown) => selector({ tools: mockTools }), {
    setState: (...args: unknown[]) => mockSetState(...args),
  }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({ useSessions: () => ({ currentSession: null }) }));
vi.mock('./useActiveTools', () => ({ useActiveTools: () => ({ isDeepResearchLive: mockLive }) }));
vi.mock('@client/app/components/Session/SessionBottom/ComposerStatusLine', () => ({
  STATUS_ITEM_HEIGHT: '24px',
  useStatusLineCompact: () => mockCompact,
}));

import DeepResearchIndicator from './DeepResearchIndicator';

const renderIndicator = () =>
  render(
    <TestWrapper>
      <DeepResearchIndicator />
    </TestWrapper>
  );

describe('DeepResearchIndicator', () => {
  beforeEach(() => {
    mockSetState.mockReset();
    mockTools = ['web_search', 'deep_research'];
    mockLive = true;
    mockCompact = false;
  });

  it('shows "Deep Research on" while Deep Research would go out with the next message', () => {
    renderIndicator();
    expect(screen.getByTestId('deep-research-status-btn').textContent).toBe('Deep Research on');
  });

  it('renders nothing when Deep Research is off or would not be sent', () => {
    mockLive = false;
    renderIndicator();
    expect(screen.queryByTestId('deep-research-status-btn')).toBeNull();
  });

  it('turns Deep Research off on click and keeps the other tools', () => {
    renderIndicator();
    fireEvent.click(screen.getByTestId('deep-research-status-btn'));
    expect(mockSetState).toHaveBeenCalledWith({ tools: ['web_search'] });
  });

  it('drops the words but keeps an accessible name when the status line is compact', () => {
    mockCompact = true;
    renderIndicator();
    const button = screen.getByTestId('deep-research-status-btn');
    expect(button.textContent).toBe('');
    expect(button.getAttribute('aria-label')).toBe('Deep Research on. Turn off');
  });
});
