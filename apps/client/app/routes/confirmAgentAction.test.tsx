import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const m = vi.hoisted(() => ({
  navigate: vi.fn(),
  id: 'abc',
  user: { id: 'u1' } as { id: string } | null,
  query: {} as Record<string, unknown>,
  mutate: vi.fn(),
  decide: {} as Record<string, unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => m.navigate,
  useParams: () => ({ id: m.id }),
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
  m.id = 'abc';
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

  const failedLoad = (status: number | undefined, data: Record<string, unknown> = {}) => ({
    isPending: false,
    isError: true,
    data: undefined,
    refetch: vi.fn(),
    error: { response: status === undefined ? undefined : { status, data } },
  });

  it('shows not-found for a 404', () => {
    m.query = failedLoad(404);
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-not-found')).toBeTruthy();
    expect(screen.queryByTestId('confirm-agent-action-retry-btn')).toBeNull();
  });

  it.each([
    ['a server error', 500],
    ['a rate limit', 429],
    ['a network failure', undefined],
  ])('offers a retry, not not-found, for %s', (_, status) => {
    const query = failedLoad(status);
    m.query = query;
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-load-error')).toBeTruthy();
    expect(screen.queryByTestId('confirm-agent-action-not-found')).toBeNull();
    fireEvent.click(screen.getByTestId('confirm-agent-action-retry-btn'));
    expect(query.refetch).toHaveBeenCalled();
  });

  it('routes to the policy interstitial when the read needs policies accepted first', () => {
    m.query = failedLoad(403, { policyAcceptanceRequired: true });
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-policy-required')).toBeTruthy();
    expect(m.navigate).toHaveBeenCalledWith({
      to: '/accept-policies',
      search: { redirectTo: '/confirm/agent-action/abc' },
      replace: true,
    });
  });

  it.each(['unpublish', 'unpublishStored'])('explains %s as a removal, with no widening arrow', operation => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({ operation, summary: { title: 'Launch notes', from: 'organization', to: 'organization' } }),
    };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-pending').textContent).toContain('Taking a page down');
    expect(screen.getByTestId('confirm-agent-action-pending').textContent).not.toContain('more people');
    expect(screen.queryByLabelText('becomes')).toBeNull();
    expect(screen.getByTestId('confirm-agent-action-audience').textContent).toBe('Team');
  });

  it('explains a notebook delete as irreversible, naming the notebook and showing no audience', () => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({ operation: 'deleteSession', public_id: null, summary: { title: 'Plans', to: 'private' } }),
    };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-title').textContent).toBe('Plans');
    expect(screen.getByText('Notebook')).toBeTruthy();
    expect(screen.getByTestId('confirm-agent-action-operation').textContent).toBe(
      'Delete the notebook, with the files you uploaded to it'
    );
    expect(screen.queryByTestId('confirm-agent-action-audience')).toBeNull();
    expect(screen.getByText(/Deleting a notebook always needs your approval, and it cannot be undone/)).toBeTruthy();
  });

  it('explains a function delete as irreversible, naming the function', () => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({ operation: 'deleteFunction', public_id: null, summary: { title: 'span', to: 'private' } }),
    };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-title').textContent).toBe('span');
    expect(screen.getByText('Function')).toBeTruthy();
    expect(screen.getByTestId('confirm-agent-action-operation').textContent).toBe(
      'Delete the function, with its pinned code, data files and shares'
    );
    expect(screen.queryByTestId('confirm-agent-action-audience')).toBeNull();
    expect(screen.getByText(/Deleting a function always needs your approval, and it cannot be undone/)).toBeTruthy();
  });

  it('names the file and who reads the lake it would be added to', () => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({
        operation: 'addDataLakeFile',
        public_id: null,
        summary: { title: 'Research', subject: 'contract.pdf', to: 'organization' },
      }),
    };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-title').textContent).toBe('Research');
    expect(screen.getByTestId('confirm-agent-action-subject').textContent).toBe('contract.pdf');
    expect(screen.getByText('Data lake')).toBeTruthy();
    expect(screen.getByTestId('confirm-agent-action-audience').textContent).toBe('Your organization');
    expect(screen.getByText(/add a file to a data lake other people can read/)).toBeTruthy();
  });

  it('labels an agent run by its outbound tools, without an audience', () => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({
        operation: 'startAgentExecution',
        public_id: null,
        summary: { title: 'web_fetch, web_search', to: 'private' },
      }),
    };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-title').textContent).toBe('web_fetch, web_search');
    expect(screen.getByText('Outbound tools')).toBeTruthy();
    expect(screen.getByTestId('confirm-agent-action-operation').textContent).toBe(
      'Start an agent run that may use these tools'
    );
    expect(screen.queryByTestId('confirm-agent-action-audience')).toBeNull();
    expect(screen.getByText(/an API key always needs your approval to use them/)).toBeTruthy();
  });

  it('names the organization a page would be shared with', () => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({ summary: { title: 'x', from: 'private', to: 'organization', to_organization: 'Acme' } }),
    };
    renderPage();
    expect(screen.getByTestId('confirm-agent-action-audience').textContent).toContain('Team: Acme');
  });

  it('shows a move between organizations as a change, under the same visibility', () => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({
        summary: {
          title: 'x',
          from: 'organization',
          to: 'organization',
          from_organization: 'Acme',
          to_organization: 'Globex',
        },
      }),
    };
    renderPage();
    const audience = screen.getByTestId('confirm-agent-action-audience').textContent;
    expect(audience).toContain('Team: Acme');
    expect(audience).toContain('Team: Globex');
    expect(screen.getByLabelText('becomes')).toBeTruthy();
  });

  it('shows no arrow when the audience does not change', () => {
    m.query = {
      isPending: false,
      isError: false,
      data: action({ summary: { title: 'x', from: 'public', to: 'public' } }),
    };
    renderPage();
    expect(screen.queryByLabelText('becomes')).toBeNull();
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
    expect(m.navigate).toHaveBeenCalledWith({
      to: '/login',
      search: { redirectTo: '/confirm/agent-action/abc' },
      replace: true,
    });
  });

  // A route param is decoded, so a crafted confirm link can carry `/`, `?` and `..` into the id.
  it('encodes a crafted id in the path it sends a signed-out visitor back to', () => {
    m.id = '../../../api/x?';
    m.user = null;
    renderPage();
    expect(m.navigate).toHaveBeenCalledWith({
      to: '/login',
      search: { redirectTo: '/confirm/agent-action/..%2F..%2F..%2Fapi%2Fx%3F' },
      replace: true,
    });
  });
});
