import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { HtmlArtifactSchema } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import HtmlArtifactViewer from './HtmlArtifactViewer';

const theme = extendTheme({ ...getThemeConfig() });
const artifact = HtmlArtifactSchema.parse({
  id: 'a1',
  type: 'html',
  title: 'Launch page',
  content: '<!DOCTYPE html><html><body><h1>Hi</h1></body></html>',
  version: 1,
  metadata: {},
  createdAt: new Date(),
  updatedAt: new Date(),
});
const renderViewer = (props: { chromeless?: boolean }) =>
  render(
    <CssVarsProvider theme={theme}>
      <HtmlArtifactViewer artifact={artifact} {...props} />
    </CssVarsProvider>
  );

describe('HtmlArtifactViewer', () => {
  it('carries its own Preview/Code strip by default', () => {
    renderViewer({});
    expect(screen.getByTestId('html-artifact-code-tab')).toBeInTheDocument();
  });

  it('drops the strip when chromeless and still renders the page', () => {
    renderViewer({ chromeless: true });
    expect(screen.queryByTestId('html-artifact-code-tab')).not.toBeInTheDocument();
    expect(screen.getByTitle('Launch page')).toBeInTheDocument();
  });
});
