import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { ProjectNotebookSection } from './$id';

vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetProjectSessions: () => ({ data: [], isLoading: false, isFetching: false, refetch: vi.fn() }),
}));
vi.mock('@client/app/components/Project/Session', () => ({ default: () => null }));
vi.mock('@client/app/components/Project/AddSessionsModal', () => ({ default: () => null }));
vi.mock('@client/app/components/Project/Files', () => ({ ProjectFiles: () => null }));
vi.mock('@client/app/components/Project/SystemPromptModal', () => ({ SystemPrompts: () => null }));
vi.mock('@client/app/components/Project/Members', () => ({ default: () => null }));
vi.mock('@client/app/components/common/Breadcrumbs', () => ({ default: () => null }));
vi.mock('@client/app/hooks/data/projects', () => ({ useGetProject: vi.fn() }));
vi.mock('@client/app/hooks/data/fabFiles', () => ({ useGetProjectFiles: vi.fn() }));
vi.mock('@client/app/hooks/data/user', () => ({ useGetUser: vi.fn() }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: vi.fn() }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: vi.fn() }));
vi.mock('@client/app/utils/react-query', () => ({
  updateAllQueryData: vi.fn(),
  useSubscribeCollection: vi.fn(),
}));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: () => undefined }));

const theme = extendTheme({ ...getThemeConfig() });

const renderToolbar = () =>
  render(
    <CssVarsProvider theme={theme}>
      <ProjectNotebookSection projectId="p1" />
    </CssVarsProvider>
  );

describe('Project notebooks toolbar', () => {
  // The toolbar is a column on phones, so loose icon buttons stretch to full width.
  // Grouping them keeps them icon-sized; jsdom cannot compute the media query.
  it('keeps the sort button, divider and refresh button in one actions group', () => {
    renderToolbar();

    const group = screen.getByTestId('project-notebooks-toolbar-actions');
    expect(within(group).getByRole('button', { name: /Sort by Name/ })).toBeTruthy();
    expect(within(group).getByTestId('project-notebooks-toolbar-divider')).toBeTruthy();
    expect(within(group).getByTestId('refresh-notebooks-btn')).toBeTruthy();
  });

  // jsdom ignores media queries in getComputedStyle, so read the emitted breakpoint rules instead.
  it('hides the divider below the sm breakpoint and shows it from sm up', () => {
    renderToolbar();

    const dividerClass = screen
      .getByTestId('project-notebooks-toolbar-divider')
      .className.split(' ')
      .find(name => name.includes('JoyDivider-root'));
    const css = Array.from(document.querySelectorAll('style'))
      .map(el => el.textContent ?? '')
      .join('\n');

    expect(css).toContain(`@media (min-width:0px){.${dividerClass}{display:none;}`);
    expect(css).toContain(`@media (min-width:600px){.${dividerClass}{display:block;}`);
  });
});
