import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import ToolIndicators from './ToolIndicators';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderCount = (mode: 'light' | 'dark', activeColor?: string) =>
  render(
    <CssVarsProvider theme={appTheme} defaultMode={mode} modeStorageKey={`tool-indicators-test-${mode}`}>
      <ToolIndicators
        activePrimaryTools={[]}
        isThinkingActive={false}
        otherActiveToolsCount={1}
        activeColor={activeColor}
      />
    </CssVarsProvider>
  );

// The "+N" count sits on the tools button over the page body. The bright green[800]
// reads on the dark body but is about 2.2:1 on the light one.
describe('ToolIndicators "+N" count', () => {
  it('uses the darker green (green[950]) in light mode', () => {
    renderCount('light');
    expect(getComputedStyle(screen.getByText('+1')).color).toBe('rgb(22, 114, 48)');
  });

  it('keeps the bright green (green[800]) in dark mode', () => {
    renderCount('dark');
    expect(getComputedStyle(screen.getByText('+1')).color).toBe('rgb(31, 184, 75)');
  });

  it('follows a custom active colour when one is passed', () => {
    renderCount('light', '#123456');
    expect(getComputedStyle(screen.getByText('+1')).color).toBe('rgb(18, 52, 86)');
  });
});
