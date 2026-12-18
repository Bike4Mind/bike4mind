import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import MarkdownViewer from './MarkdownViewer';

vi.mock('../Charts/MermaidChart', () => ({ default: () => <div data-testid="mermaid" /> }));

const appTheme = extendTheme({ ...getThemeConfig() });
const PDF_TEXT = 'Master services agreement\nEffective 1 June\n\nTerm and renewal\nAuto-renews yearly';

const renderDoc = (preserveLineBreaks: boolean) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <MarkdownViewer content={PDF_TEXT} preserveLineBreaks={preserveLineBreaks} />
    </CssVarsProvider>
  );

describe('MarkdownViewer preserveLineBreaks', () => {
  it('keeps a single newline as a line break and a blank line as a paragraph break', () => {
    const { container } = renderDoc(true);

    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelectorAll('br')).toHaveLength(2);
  });

  it('collapses single newlines by default, as markdown does', () => {
    const { container } = renderDoc(false);

    expect(container.querySelectorAll('br')).toHaveLength(0);
  });
});
