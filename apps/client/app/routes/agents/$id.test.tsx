import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import ViewAgentPage from './$id';

const getAgentByIdFromServer = vi.fn();
vi.mock('@client/app/utils/agentsAPICalls', () => ({
  getAgentByIdFromServer: (id: string) => getAgentByIdFromServer(id),
}));

const useDocumentTitle = vi.fn();
vi.mock('@client/app/hooks/useDocumentTitle', () => ({
  useDocumentTitle: (title?: string) => useDocumentTitle(title),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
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

vi.mock('@client/app/components/Agent/AgentView', () => ({
  default: ({ title }: { title: string }) => <div data-testid="agent-view">{title}</div>,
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
