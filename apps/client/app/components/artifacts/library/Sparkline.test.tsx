// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { Sparkline, sparklinePoints } from './Sparkline';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('Sparkline', () => {
  it('draws all zeros as a flat line on the baseline', () => {
    expect(sparklinePoints([0, 0, 0, 0, 0, 0, 0], 60, 18)).toBe('0,16 10,16 20,16 30,16 40,16 50,16 60,16');
  });

  it('draws an empty or single-value series as a flat line, never NaN', () => {
    expect(sparklinePoints([], 60, 18)).toBe('0,16 60,16');
    expect(sparklinePoints([5], 60, 18)).toBe('0,2 60,2');
  });

  it('scales the highest day to the top', () => {
    expect(sparklinePoints([0, 4, 2], 20, 18)).toBe('0,16 10,2 20,9');
  });

  it('renders a decorative polyline', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <Sparkline values={[0, 0, 0, 0, 0, 0, 0]} data-testid="spark" />
      </CssVarsProvider>
    );
    const svg = screen.getByTestId('spark');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg.querySelector('polyline')?.getAttribute('points')).not.toContain('NaN');
  });
});
