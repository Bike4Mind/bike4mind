import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const m = vi.hoisted(() => ({
  navigate: vi.fn(),
  user: { id: 'u1' } as { id: string } | null,
  query: {} as Record<string, unknown>,
  mutate: vi.fn(),
  decide: {} as Record<string, unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => m.navigate,
  useParams: () => ({ id: 'abc' }),
}));
vi.mock('../contexts/UserContext', () => ({ useUser: () => ({ currentUser: m.user }) }));
vi.mock('../hooks/data/mcpConfirmations', () => ({
  useMcpConfirmation: () => m.query,
  useDecideMcpConfirmation: () => ({ mutate: m.mutate, isPending: false, isError: false, ...m.decide }),
}));

import ConfirmAgentActionPage from './confirmAgentAction';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderPage = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ConfirmAgentActionPage />
    </CssVarsProvider>
  );

const action = (overrides: Record<string, unknown> = {}) => ({
  id: 'abc',
  status: 'pending',
  operation: 'republishStored',
  public_id: 'pg1',
  summary: { title: 'Launch notes', from: 'organization', to: 'public' },
  expires_at: '2026-12-04T13:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.user = { id: 'u1' };
  m.query = { isPending: false, isError: false, data: action() };
  m.decide = {};
});

describe('ConfirmAgentActionPage', () => {
  it('shows the page, the operation and the audience change for a pending action', () => {
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-pending')).toBeTruthy();
    expect(screen.getByTestId('confirm-agent-action-title').textContent).toBe('Launch notes');
    expect(screen.getByTestId('confirm-agent-action-operation').textContent).toBe('Publish a new version of the page');
    const audience = screen.getByTestId('confirm-agent-action-audience').textContent;
    expect(audience).toContain('Team');
    expect(audience).toContain('Public');
  });

  it.each(['approve', 'deny'] as const)('%s answers the action', choice => {
    renderPage();
    fireEvent.click(screen.getByTestId(`confirm-agent-action-${choice}-btn`));
    expect(m.mutate).toHaveBeenCalledWith(choice, expect.any(Object));
  });

  it('disables both buttons while an answer is in flight', () => {
    m.decide = { isPending: true, variables: 'approve' };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-approve-btn').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('confirm-agent-action-deny-btn').hasAttribute('disabled')).toBe(true);
  });

  it('routes to the policy interstitial when the account must accept policies first', () => {
    m.mutate.mockImplementation((_choice, opts: { onError: (e: unknown) => void }) =>
      opts.onError({ response: { data: { policyAcceptanceRequired: true } } })
    );
    renderPage();
    fireEvent.click(screen.getByTestId('confirm-agent-action-approve-btn'));
    expect(m.navigate).toHaveBeenCalledWith({
      to: '/accept-policies',
      search: { redirectTo: '/confirm/agent-action/abc' },
    });
  });

  it('shows not-found for a 404', () => {
    m.query = { isPending: false, isError: true, data: undefined };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-not-found')).toBeTruthy();
  });

  it.each(['approved', 'declined', 'expired', 'withdrawn', 'executing'])(
    'renders a %s action read-only, with no buttons',
    status => {
      m.query = { isPending: false, isError: false, data: action({ status }) };
      renderPage();
      expect(screen.getByTestId(`confirm-agent-action-${status}`)).toBeTruthy();
      expect(screen.queryByTestId('confirm-agent-action-approve-btn')).toBeNull();
      expect(screen.queryByTestId('confirm-agent-action-deny-btn')).toBeNull();
    }
  );

  it('shows why a failed action did not run', () => {
    m.query = { isPending: false, isError: false, data: action({ status: 'failed', error: 'The page changed' }) };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-failed').textContent).toContain('The page changed');
  });

  it('sends a signed-out visitor to login and back', () => {
    m.user = null;
    const { container } = renderPage();
    expect(container.textContent).toBe('');
    expect(m.navigate).toHaveBeenCalledWith({ to: '/login', search: { redirectTo: '/confirm/agent-action/abc' } });
  });
});
