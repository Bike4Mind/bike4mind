// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: { promptCacheTtl: '5m' }, updatePreferences: vi.fn() }),
}));

import PromptCacheDefaultCard from './PromptCacheDefaultCard';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('PromptCacheDefaultCard', () => {
  it('names the select after its row title', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <PromptCacheDefaultCard />
      </CssVarsProvider>
    );

    expect(screen.getByRole('combobox', { name: 'Prompt Cache' })).toHaveTextContent('5 minutes');
  });
});
