// @vitest-environment jsdom
import { getThemeConfig } from '@client/app/utils/themes';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import FileBrowserActions from './Actions';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) => (opts?.count === undefined ? key : `${key}:${opts.count}`),
  }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const renderActions = (props: Partial<React.ComponentProps<typeof FileBrowserActions>> = {}) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <FileBrowserActions
        selectedCount={0}
        tags={[]}
        onSelectAll={vi.fn()}
        onDelete={vi.fn()}
        onAdd={vi.fn()}
        onShare={vi.fn()}
        onTag={vi.fn()}
        {...props}
      />
    </CssVarsProvider>
  );

// jsdom does not evaluate the md breakpoint that hides the text label on phones, so a role
// query alone would pass from the label text; the explicit aria-label is what keeps the name below md.
const expectNamedAddButton = (name: string) => {
  const add = screen.getByRole('button', { name });
  expect(add).toBe(screen.getByTestId('file-browser-add-files-btn'));
  expect(add).toHaveAttribute('aria-label', name);
  return add;
};

describe('FileBrowserActions add button name', () => {
  it('names the add button with the idle label when nothing is selected', () => {
    renderActions({ selectedCount: 0 });

    expect(expectNamedAddButton('file_browser.add_files')).toBeDisabled();
  });

  it('names the add button with the counted notebook label when files are selected', () => {
    renderActions({ selectedCount: 1 });

    expectNamedAddButton('file_browser.add_files_to_notebook:1');
  });

  it('uses the caller-provided label key for the accessible name', () => {
    renderActions({ selectedCount: 3, addButtonLabelKey: 'file_browser.add_files_to_project' });

    expectNamedAddButton('file_browser.add_files_to_project:3');
  });

  it('keeps the accessible name equal to the label the desktop view shows', () => {
    renderActions({ selectedCount: 2 });

    const add = screen.getByTestId('file-browser-add-files-btn');
    expect(add.getAttribute('aria-label')).toBe(add.textContent);
  });
});
