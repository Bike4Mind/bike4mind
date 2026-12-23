import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import DiffPreview from './DiffPreview';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const FILE_NAME = 'quarterly-report-draft-v2-1.md';

const renderPreview = () =>
  render(
    <DiffPreview
      open
      onClose={vi.fn()}
      fileName={FILE_NAME}
      original={'old line'}
      modified={'new line'}
      diff={{ additions: 1, deletions: 1, changes: 2, hunks: '-old line\n+new line' }}
      onApply={vi.fn()}
      onReject={vi.fn()}
    />,
    { wrapper: TestWrapper }
  );

// jsdom does no layout, so these pin the flex rules that keep the header readable.
describe('DiffPreview header', () => {
  it('keeps the counters whole, on their own line when the row is too narrow', () => {
    renderPreview();
    const counters = screen.getByTestId('diff-preview-counters');

    expect(getComputedStyle(counters).flexShrink).toBe('0');
    for (const label of ['+1', '-1', '~2 changes']) {
      expect(within(counters).getByText(label)).toBeInTheDocument();
    }
    expect(getComputedStyle(counters.parentElement as HTMLElement).flexWrap).toBe('wrap');
  });

  it('reserves room for the close button', () => {
    renderPreview();
    const row = screen.getByTestId('diff-preview-counters').parentElement as HTMLElement;

    expect(getComputedStyle(row).paddingRight).toBe(appTheme.spacing(5));
  });

  it('truncates a long title and keeps the full file name on hover', () => {
    renderPreview();
    const text = within(screen.getByTestId('diff-preview-title')).getByTitle(FILE_NAME);

    expect(text).toHaveTextContent(`Diff Preview - ${FILE_NAME}`);
    expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
    expect(getComputedStyle(text).whiteSpace).toBe('nowrap');
  });
});
