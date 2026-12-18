// @vitest-environment jsdom
import { IFileTag } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import FileBrowserActions from './Actions';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) => (opts?.count === undefined ? key : `${key}:${opts.count}`),
  }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const tag = { name: 'Urgent', color: '#f00', icon: '!' } as IFileTag;
const lake = { id: 'lake-1', name: 'Research', datalakeTag: 'lake:research' };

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

// jsdom does not apply the md breakpoint that hides the text span on phones, so a role query alone
// would pass from the visible text; asserting aria-label is what proves the name survives below md.
const expectNamed = (testId: string, name: string) => {
  const button = screen.getByRole('button', { name });
  expect(button).toBe(screen.getByTestId(testId));
  expect(button).toHaveAttribute('aria-label', name);
  return button;
};

describe('FileBrowserActions accessible names', () => {
  it('names the select all button', () => {
    renderActions({ selectedCount: 0 });

    expectNamed('file-browser-select-all-btn', 'file_browser.select_all');
  });

  it('names the select all button as unselect all when files are selected', () => {
    renderActions({ selectedCount: 2 });

    expectNamed('file-browser-select-all-btn', 'file_browser.unselect_all');
  });

  it('names the delete button with the selected count', () => {
    renderActions({ selectedCount: 3 });

    expectNamed('file-browser-delete-btn', 'file_browser.delete_count_file:3');
  });

  it('names the share button with the selected count', () => {
    renderActions({ selectedCount: 3 });

    expectNamed('file-browser-share-btn', 'file_browser.share_count_file:3');
  });

  it('names the tag menu button, and switches to the tagging label while a tag is applied', async () => {
    let finish: () => void = () => {};
    const onTag = vi.fn(() => new Promise<void>(resolve => (finish = resolve)));
    renderActions({ selectedCount: 1, tags: [tag], onTag });

    fireEvent.click(expectNamed('file-browser-tag-menu-btn', 'file_browser.tag_files'));
    fireEvent.click(await screen.findByTestId('file-browser-tag-menu-item'));

    expectNamed('file-browser-tag-menu-btn', 'file_browser.tagging');
    finish();
    await waitFor(() => expectNamed('file-browser-tag-menu-btn', 'file_browser.tag_files'));
  });

  it('names the add to lake menu button', () => {
    renderActions({ selectedCount: 1, lakes: [lake], onAddToLake: vi.fn() });

    expectNamed('file-browser-lake-menu-btn', 'file_browser.add_to_lake');
  });

  it('names the previous and next page buttons', () => {
    renderActions({ currentPage: 2, totalPages: 3, onPageChange: vi.fn() });

    expectNamed('file-browser-prev-page-btn', 'file_browser.previous');
    expectNamed('file-browser-next-page-btn', 'file_browser.next');
  });

  it('keeps each accessible name equal to the label the desktop view shows', () => {
    renderActions({
      selectedCount: 2,
      tags: [tag],
      lakes: [lake],
      onAddToLake: vi.fn(),
      currentPage: 2,
      totalPages: 3,
      onPageChange: vi.fn(),
    });

    for (const testId of [
      'file-browser-prev-page-btn',
      'file-browser-next-page-btn',
      'file-browser-delete-btn',
      'file-browser-share-btn',
      'file-browser-tag-menu-btn',
      'file-browser-lake-menu-btn',
      'file-browser-select-all-btn',
    ]) {
      const button = screen.getByTestId(testId);
      expect(button.getAttribute('aria-label'), testId).toBe(button.textContent);
    }
  });
});
