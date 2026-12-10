// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import HighlightedCode from './HighlightedCode';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderCode = (search?: string) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <HighlightedCode code={'const zebra = 1;\nconsole.log(zebra);'} language="javascript" search={search} />
    </CssVarsProvider>
  ).container;

describe('HighlightedCode search', () => {
  it('marks each match of the search term and keeps the code text', () => {
    const container = renderCode('zebra');
    expect(Array.from(container.querySelectorAll('mark')).map(mark => mark.textContent)).toEqual(['zebra', 'zebra']);
    expect(container.querySelector('pre')).toHaveTextContent('const zebra = 1; console.log(zebra);');
  });

  it('marks nothing without a search term', () => {
    expect(renderCode().querySelector('mark')).toBeNull();
  });
});
