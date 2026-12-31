import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import AgentQuickActions from './AgentQuickActions';

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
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

vi.mock('@client/app/components/common/ConfirmationModal/index', () => ({ default: () => null }));
vi.mock('./VoiceCustomizeModal', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderActions = (props: React.ComponentProps<typeof AgentQuickActions>) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AgentQuickActions {...props} />
    </CssVarsProvider>
  );

describe('AgentQuickActions', () => {
  it('names the edit and delete icon buttons after the agent', () => {
    renderActions({ agentId: 'a1', agentName: 'Researcher', isOwner: true });
    expect(screen.getByTestId('agent-quick-action-edit').getAttribute('aria-label')).toBe('Edit agent Researcher');
    expect(screen.getByTestId('agent-quick-action-delete').getAttribute('aria-label')).toBe('Delete agent Researcher');
    expect(screen.getByRole('button', { name: 'Edit agent Researcher' })).toBeTruthy();
  });

  it('falls back to a generic name when the agent name is missing', () => {
    renderActions({ agentId: 'a1', isOwner: true });
    expect(screen.getByRole('button', { name: 'Edit agent' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete agent' })).toBeTruthy();
  });

  it('names the voice agent edit button for what it opens', () => {
    renderActions({ agentId: 'a1', agentName: 'Voice', isVoiceAgent: true, isOwner: false });
    expect(screen.getByRole('button', { name: 'Customize agent Voice' })).toBeTruthy();
    expect(screen.queryByTestId('agent-quick-action-delete')).toBeNull();
  });

  it('shows neither edit nor delete to a viewer who does not own the agent', () => {
    const { container } = renderActions({ agentId: 'a1', agentName: 'Researcher', isOwner: false });
    expect(screen.queryByTestId('agent-quick-action-edit')).toBeNull();
    expect(screen.queryByTestId('agent-quick-action-delete')).toBeNull();
    expect(container.querySelector('.card-actions')).toBeNull();
  });
});
