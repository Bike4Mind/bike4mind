import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { useGetProject } from '@client/app/hooks/data/projects';
import { useGetProjectFiles } from '@client/app/hooks/data/fabFiles';
import { useUser } from '@client/app/contexts/UserContext';
import { useLogEvent } from '@client/app/hooks/data/analytics';
import ProjectPage, { ProjectNotebookSection } from './$id';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useParams: () => ({ id: 'p1' }),
  useNavigate: () => navigate,
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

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

const httpError = (status: number) =>
  new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });

const failProjectLoad = (error: unknown) =>
  vi.mocked(useGetProject).mockReturnValue({ data: undefined, isLoading: false, isError: true, error } as never);

const queryClient = new QueryClient();
const page = () => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={theme}>
      <ProjectPage />
    </CssVarsProvider>
  </QueryClientProvider>
);

describe('Project page that cannot be opened', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useGetProjectFiles).mockReturnValue({
      data: [],
      isLoading: false,
      isFetching: false,
      refetch: vi.fn(),
    } as never);
    vi.mocked(useUser).mockReturnValue({ currentUser: { id: 'u1' } } as never);
    vi.mocked(useLogEvent).mockReturnValue({ mutate: vi.fn() } as never);
  });

  // The project GET answers 404 for a project the user cannot read as well as a missing one.
  it.each([404, 403])('says why and goes back to the project list on a %i', status => {
    failProjectLoad(httpError(status));
    render(page());

    expect(toast.error).toHaveBeenCalledWith('Project not found, or you do not have access to it.');
    expect(navigate).toHaveBeenCalledWith({ to: '/projects' });
  });

  it('shows the message once when the page re-renders before the redirect lands', () => {
    failProjectLoad(httpError(404));
    const { rerender } = render(page());
    // A fresh error object re-runs the effect, as a refetch would.
    failProjectLoad(httpError(404));
    rerender(page());

    expect(navigate).toHaveBeenCalledTimes(2);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('still redirects without the message on any other failure', () => {
    failProjectLoad(httpError(500));
    render(page());

    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ to: '/projects' });
  });
});
