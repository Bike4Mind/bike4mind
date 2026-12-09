import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import ProjectsPage from './index';

const mocks = vi.hoisted(() => ({
  projects: [] as Array<{ id: string; name: string }>,
  useSearchProjects: vi.fn(),
}));

vi.mock('@client/app/hooks/data/projects', () => ({ useSearchProjects: mocks.useSearchProjects }));
vi.mock('@client/app/components/Project/Card', () => ({
  default: ({ project }: { project: { id: string } }) => <div data-testid={`project-card-${project.id}`} />,
}));
vi.mock('@client/app/components/Project/CreateModal', () => ({
  default: ({ testId }: { testId?: string }) => <button data-testid={testId ?? 'project-create-btn'} />,
}));
vi.mock('@client/app/components/Project/PendingInvites', () => ({ default: () => null }));
vi.mock('@client/app/components/help', () => ({ ContextHelpButton: () => null }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: () => undefined }));

const theme = extendTheme({ ...getThemeConfig() });

const renderPage = () =>
  render(
    <CssVarsProvider theme={theme}>
      <ProjectsPage />
    </CssVarsProvider>
  );

// SearchBar debounces by 300 ms before the page sees the query.
const search = (value: string) => {
  fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value } });
  act(() => {
    vi.advanceTimersByTime(400);
  });
};

const lastSearchArg = () => mocks.useSearchProjects.mock.calls.at(-1)?.[0];

describe('Projects page search', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.projects = [
      { id: 'p1', name: 'QA refresh check' },
      { id: 'p2', name: 'Roadmap' },
    ];
    mocks.useSearchProjects.mockReset();
    mocks.useSearchProjects.mockImplementation((term: string) => ({
      data: {
        pages: [{ data: mocks.projects.filter(p => p.name.toLowerCase().includes(term.toLowerCase())) }],
      },
      isLoading: false,
      isFetching: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the first-run state when the user has no projects', () => {
    mocks.projects = [];
    renderPage();

    expect(screen.getByTestId('projects-empty-state')).toHaveTextContent('No projects yet');
    expect(screen.getByTestId('projects-empty-state')).toHaveTextContent(
      'Projects help you organize notebooks, files, and collaborators in one place.'
    );
    expect(screen.getByTestId('projects-empty-create-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('projects-no-results')).not.toBeInTheDocument();
  });

  it('shows a no-results state without the first-project prompt when a search matches nothing', () => {
    renderPage();
    search('nothing-matches-this');

    expect(screen.getByTestId('projects-no-results')).toHaveTextContent('No matching projects');
    expect(screen.getByTestId('projects-no-results')).not.toHaveTextContent('No projects yet');
    expect(screen.getByTestId('projects-no-results')).toHaveTextContent(
      'No projects match "nothing-matches-this". Try a different search.'
    );
    expect(screen.queryByTestId('projects-empty-state')).not.toBeInTheDocument();
    expect(screen.queryByTestId('projects-empty-create-btn')).not.toBeInTheDocument();
  });

  it('trims a padded query and collapses inner spaces, keeping the typed text in the input', () => {
    renderPage();
    search('  QA   refresh  ');

    expect(lastSearchArg()).toBe('QA refresh');
    expect(screen.getByTestId('project-card-p1')).toBeInTheDocument();
    expect(screen.queryByTestId('project-card-p2')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Search')).toHaveValue('  QA   refresh  ');
  });

  it('lists every project for a spaces-only query', () => {
    renderPage();
    const callsBefore = mocks.useSearchProjects.mock.calls.length;
    search('   ');

    expect(mocks.useSearchProjects.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(screen.getByPlaceholderText('Search')).toHaveValue('   ');
    expect(lastSearchArg()).toBe('');
    expect(screen.getByTestId('project-card-p1')).toBeInTheDocument();
    expect(screen.getByTestId('project-card-p2')).toBeInTheDocument();
    expect(screen.queryByTestId('projects-no-results')).not.toBeInTheDocument();
    expect(screen.queryByTestId('projects-empty-state')).not.toBeInTheDocument();
  });
});
