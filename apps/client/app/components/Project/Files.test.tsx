import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { getThemeConfig } from '@client/app/utils/themes';
import { ProjectFiles } from './Files';

vi.mock('@client/app/hooks/data/projects', () => ({
  useRemoveFilesFromProject: () => ({ mutate: vi.fn() }),
  useAddFilesToProject: () => ({ mutate: vi.fn() }),
}));
vi.mock('@client/app/components/Files/EmbeddedFileBrowser', () => ({ default: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  createFabFileOnServerWithUpload: vi.fn().mockResolvedValue({ id: 'new-file' }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('./File', () => ({ default: () => null }));

const theme = extendTheme({ ...getThemeConfig() });

const renderToolbar = (queryClient = new QueryClient()) =>
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={theme}>
        <ProjectFiles projectId="p1" files={[]} isLoading={false} isFetching={false} onRefresh={vi.fn()} />
      </CssVarsProvider>
    </QueryClientProvider>
  );

describe('Project files toolbar', () => {
  // The toolbar is a column on phones, so loose icon buttons stretch to full width.
  // Grouping them keeps them icon-sized; jsdom cannot compute the media query.
  it('keeps the sort buttons, divider and refresh button in one actions group', () => {
    renderToolbar();

    const group = screen.getByTestId('project-files-toolbar-actions');
    expect(within(group).getByRole('button', { name: /Sort by Name/ })).toBeTruthy();
    expect(within(group).getByRole('button', { name: /Sort by Date/ })).toBeTruthy();
    expect(within(group).getByTestId('project-files-toolbar-divider')).toBeTruthy();
    expect(within(group).getByTestId('refresh-files-btn')).toBeTruthy();
  });

  it('leaves the upload and file browser buttons outside the actions group', () => {
    renderToolbar();

    const group = screen.getByTestId('project-files-toolbar-actions');
    expect(within(group).queryByTestId('project-file-browser-btn')).toBeNull();
    expect(screen.getByTestId('project-file-browser-btn')).toBeTruthy();
  });

  // jsdom ignores media queries in getComputedStyle, so read the emitted breakpoint rules instead.
  it('hides the divider below the sm breakpoint and shows it from sm up', () => {
    renderToolbar();

    const dividerClass = screen
      .getByTestId('project-files-toolbar-divider')
      .className.split(' ')
      .find(name => name.includes('JoyDivider-root'));
    const css = Array.from(document.querySelectorAll('style'))
      .map(el => el.textContent ?? '')
      .join('\n');

    expect(css).toContain(`@media (min-width:0px){.${dividerClass}{display:none;}`);
    expect(css).toContain(`@media (min-width:600px){.${dividerClass}{display:block;}`);
  });
});

describe('Project files upload', () => {
  it('marks cached file search lists stale', async () => {
    const listKey = fabFileKeys.searchPaginated({ page: 1 });
    const queryClient = new QueryClient();
    queryClient.setQueryData(listKey, { data: [], total: 0 });
    const { container } = renderToolbar(queryClient);

    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    await waitFor(() => expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true));
  });
});
