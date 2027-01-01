import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import ViewAgentPage from './$id';

const getAgentByIdFromServer = vi.fn();
vi.mock('@client/app/utils/agentsAPICalls', () => ({
  getAgentByIdFromServer: (id: string) => getAgentByIdFromServer(id),
}));

const useDocumentTitle = vi.fn();
vi.mock('@client/app/hooks/useDocumentTitle', () => ({
  useDocumentTitle: (title?: string) => useDocumentTitle(title),
}));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useParams: () => ({ id: 'agent-1' }),
}));

vi.mock('@client/app/hooks/agent/useAgentDelete', () => ({
  useAgentDelete: () => ({
    showDeleteModal: false,
    isDeleting: false,
    openDeleteModal: vi.fn(),
    closeDeleteModal: vi.fn(),
    handleDelete: vi.fn(),
  }),
}));

const currentUser = vi.hoisted(() => ({ id: 'owner-1' }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser }) }));

vi.mock('@client/app/components/Agent/AgentView', () => ({
  default: ({ title, headerActions }: { title: string; headerActions?: React.ReactNode }) => (
    <div data-testid="agent-view">
      {title}
      {headerActions}
    </div>
  ),
}));
vi.mock('@client/app/components/common/ConfirmationModal/index', () => ({ default: () => null }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

describe('ViewAgentPage - document title', () => {
  beforeEach(() => {
    getAgentByIdFromServer.mockReset();
    useDocumentTitle.mockClear();
  });

  it('sets the tab title to the agent name once the agent loads', async () => {
    getAgentByIdFromServer.mockResolvedValue({ id: 'agent-1', name: 'Alpha' });
    render(<ViewAgentPage />);

    expect(await screen.findByTestId('agent-view')).toHaveTextContent('Alpha');
    expect(useDocumentTitle).toHaveBeenLastCalledWith('Alpha');
  });

  it('falls back to the heading placeholder for an unnamed agent', async () => {
    getAgentByIdFromServer.mockResolvedValue({ id: 'agent-1', name: '' });
    render(<ViewAgentPage />);

    expect(await screen.findByTestId('agent-view')).toHaveTextContent('Untitled Agent');
    expect(useDocumentTitle).toHaveBeenLastCalledWith('Untitled Agent');
  });

  it('leaves the title untouched while loading and when the agent is not found', async () => {
    getAgentByIdFromServer.mockRejectedValue(new Error('nope'));
    render(<ViewAgentPage />);

    expect(await screen.findByText('Agent not found')).toBeInTheDocument();
    expect(useDocumentTitle).not.toHaveBeenCalledWith(expect.any(String));
  });
});

const appTheme = extendTheme({ ...getThemeConfig() });
const renderPage = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ViewAgentPage />
    </CssVarsProvider>
  );

describe('ViewAgentPage - owner actions', () => {
  beforeEach(() => getAgentByIdFromServer.mockReset());

  it('offers edit and delete to the owner', async () => {
    getAgentByIdFromServer.mockResolvedValue({ id: 'agent-1', name: 'Alpha', userId: 'owner-1' });
    renderPage();

    expect(await screen.findByTestId('agent-edit-btn')).toBeInTheDocument();
    expect(screen.getByTestId('agent-view-menu-btn')).toBeInTheDocument();
  });

  it('hides edit and delete from a viewer who reaches the agent by a share', async () => {
    getAgentByIdFromServer.mockResolvedValue({ id: 'agent-1', name: 'Alpha', userId: 'someone-else' });
    renderPage();

    expect(await screen.findByTestId('agent-view')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-edit-btn')).toBeNull();
    expect(screen.queryByTestId('agent-view-menu-btn')).toBeNull();
  });
});

describe('ViewAgentPage - not found', () => {
  it('links back to the agents list', async () => {
    getAgentByIdFromServer.mockReset();
    getAgentByIdFromServer.mockRejectedValue(new Error('nope'));
    renderPage();

    fireEvent.click(await screen.findByTestId('agent-not-found-back-btn'));

    expect(navigate).toHaveBeenCalledWith({ to: '/agents' });
  });
});
