import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { ProjectFiles } from './Files';

vi.mock('@client/app/hooks/data/projects', () => ({
  useRemoveFilesFromProject: () => ({ mutate: vi.fn() }),
  useAddFilesToProject: () => ({ mutate: vi.fn() }),
}));
vi.mock('@client/app/components/Files/EmbeddedFileBrowser', () => ({ default: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./File', () => ({ default: () => null }));

const theme = extendTheme({ ...getThemeConfig() });

const renderToolbar = () =>
  render(
    <CssVarsProvider theme={theme}>
      <ProjectFiles projectId="p1" files={[]} isLoading={false} isFetching={false} onRefresh={vi.fn()} />
    </CssVarsProvider>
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
