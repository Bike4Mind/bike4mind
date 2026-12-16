// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@client/app/components/artifacts/library/ArtifactLibrary', () => ({
  ArtifactLibrary: ({ heading }: { heading?: React.ReactNode }) => (
    <div data-testid="artifact-library-stub">{heading}</div>
  ),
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

  it('hands the page heading to the library, which sets it beside the search', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <ArtifactsPage />
      </CssVarsProvider>
    );
    expect(screen.getByTestId('artifact-library-stub')).toHaveTextContent('Artifacts');
  });
});
