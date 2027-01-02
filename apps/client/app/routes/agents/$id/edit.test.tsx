import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import EditAgentPage from './edit';

const getAgentByIdFromServer = vi.fn();
vi.mock('@client/app/utils/agentsAPICalls', () => ({
  getAgentByIdFromServer: (id: string) => getAgentByIdFromServer(id),
  updateAgentToServer: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useParams: () => ({ id: 'agent-1' }),
}));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
const currentUser = vi.hoisted(() => ({ id: 'owner-1' }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser }) }));
vi.mock('@client/app/components/Agent/AgentForm', () => ({ default: () => <div data-testid="agent-form" /> }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

beforeEach(() => {
  navigate.mockReset();
  getAgentByIdFromServer.mockReset();
});

describe('EditAgentPage', () => {
  it('shows the form to the owner', async () => {
    getAgentByIdFromServer.mockResolvedValue({ id: 'agent-1', userId: 'owner-1' });
    render(<EditAgentPage />);

    expect(await screen.findByTestId('agent-form')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('sends a non-owner to the agent page', async () => {
    getAgentByIdFromServer.mockResolvedValue({ id: 'agent-1' });
    render(<EditAgentPage />);

    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/agents/agent-1', replace: true }));
    expect(screen.queryByTestId('agent-form')).toBeNull();
  });
});
