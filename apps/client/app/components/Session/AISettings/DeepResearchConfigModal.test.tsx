import React from 'react';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import DeepResearchConfigModal from './DeepResearchConfigModal';

vi.mock('@client/app/contexts/LLMContext', () => {
  const state = { deepResearchConfig: { duration: 4.5, maxDepth: 10 }, setLLM: vi.fn() };
  return { useLLM: (selector: (s: typeof state) => unknown) => selector(state) };
});

const appTheme = extendTheme({ ...getThemeConfig() });

describe('DeepResearchConfigModal', () => {
  // jsdom does no layout, so this pins the styles that keep the number clear of the "cycles" suffix.
  it('gives the max search depth input room for 10', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <DeepResearchConfigModal open onClose={vi.fn()} />
      </CssVarsProvider>
    );
    const input = screen.getByTestId('deep-research-max-depth-input') as HTMLInputElement;
    expect(input.value).toBe('10');
    expect(getComputedStyle(input).minWidth).toBe('5ch');
    expect(getComputedStyle(input.parentElement!).width).toBe('auto');
    expect(input.parentElement).toHaveTextContent('cycles');
  });
});
