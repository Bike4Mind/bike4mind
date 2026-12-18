import React from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '../../../utils/themes';
import { COACH_COVER_SELECTOR } from '../../tutorial/coachCover';

const appTheme = extendTheme({ ...getThemeConfig() });

vi.mock('./ToolsSection', () => ({ default: () => <div data-testid="tools-section" /> }));
vi.mock('../../common/ToolIndicators', () => ({
  default: () => null,
  ICONED_MCP_SERVERS: [],
  AGENT_ONLY_MCP_SERVERS: [],
  hasToolIndicators: () => false,
}));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ data: [{ id: 'gpt-4o', name: 'GPT-4o', supportsTools: true }] }),
}));

import ToolsButton from './ToolsButton';
import { useAdvancedAISettings } from './useAdvancedAISettingsStore';

const props = {
  isMobile: true,
  isTablet: false,
  tools: [] as never[],
  toolMode: 'smart',
  onRollDice: vi.fn(),
  activePrimaryTools: [] as never[],
  isThinkingActive: false,
  otherActiveToolsCount: 0,
  enabledMcpServers: null,
  availableMcpServers: [] as string[],
  setTools: vi.fn(),
  model: 'gpt-4o',
};

// The tutorial coach card hides under an overlay marked data-coach-cover, so the phone Tools panel carries the mark
// while it is open; otherwise the card floats over the panel's middle and covers the rows a step asks the user to use.
describe('ToolsButton coach card cover', () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    useAdvancedAISettings.setState({ toolsDropdownOpen: false });
  });

  it('marks the phone Tools panel as a card cover only while it is open', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <ToolsButton {...props} />
      </CssVarsProvider>
    );
    expect(document.querySelector(COACH_COVER_SELECTOR)).toBeNull();

    act(() => useAdvancedAISettings.setState({ toolsDropdownOpen: true }));
    const cover = document.querySelector(COACH_COVER_SELECTOR);
    expect(cover).not.toBeNull();
    expect(cover!.querySelector('[data-testid="tools-section"]')).not.toBeNull();

    act(() => useAdvancedAISettings.setState({ toolsDropdownOpen: false }));
    expect(document.querySelector(COACH_COVER_SELECTOR)).toBeNull();
  });
});
