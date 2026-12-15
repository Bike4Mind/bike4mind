// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@client/app/components/artifacts/library/ArtifactLibrary', () => ({
  ArtifactLibrary: () => <div data-testid="artifact-library-stub" />,
}));

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => ({}), useNavigate: () => vi.fn() }),
}));

import ArtifactsPage from './index';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('ArtifactsPage', () => {
  it('names the page in the tab title, replacing the previous page title', () => {
    document.title = 'My notebook | Notebook';
    render(
      <CssVarsProvider theme={appTheme}>
        <ArtifactsPage />
      </CssVarsProvider>
    );
    expect(document.title).toBe('Artifacts');
  });
});
