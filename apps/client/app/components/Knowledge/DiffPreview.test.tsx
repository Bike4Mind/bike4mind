import { fireEvent, render, screen, within } from '@testing-library/react';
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
  it('lets the counter group and the chips inside it wrap on narrow rows', () => {
    renderPreview();
    const counters = screen.getByTestId('diff-preview-counters');

    expect(getComputedStyle(counters).flexShrink).toBe('0');
    expect(getComputedStyle(counters).flexWrap).toBe('wrap');
    expect(getComputedStyle(counters).maxWidth).toBe('100%');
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

  it('uses the full title as the accessible dialog name', () => {
    renderPreview();
    const name = `Diff Preview - ${FILE_NAME}`;
    expect(screen.getByRole('dialog', { name })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name })).toBeInTheDocument();
  });

  it('offers the full file name in a tooltip and includes the title in the tab order', async () => {
    renderPreview();
    const text = within(screen.getByTestId('diff-preview-title')).getByText(`Diff Preview - ${FILE_NAME}`);
    expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
    expect(getComputedStyle(text).whiteSpace).toBe('nowrap');
    expect(text).toHaveAttribute('tabindex', '0');

    fireEvent.mouseOver(text);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(FILE_NAME);
  });
});
