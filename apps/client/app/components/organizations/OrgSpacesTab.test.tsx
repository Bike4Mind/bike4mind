// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  search: {} as Record<string, unknown>,
  useOrgSpaces: vi.fn(),
  useOrgSpace: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useSearch: (opts?: { select?: (s: Record<string, unknown>) => unknown }) =>
    opts?.select ? opts.select(mocks.search) : mocks.search,
}));
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@client/app/hooks/data/orgSpaces', () => ({
  useOrgSpaces: mocks.useOrgSpaces,
  useOrgSpace: mocks.useOrgSpace,
}));

import OrgSpacesTab from './OrgSpacesTab';

const SPACE_ID = '650000000000000000000aaa';
const OWNER_ID = '650000000000000000000002';
const GUEST_ID = '650000000000000000000001';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderTab = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <OrgSpacesTab organizationId="org1" />
    </CssVarsProvider>
  );

const person = (userId: string, role: string, inOrg: boolean, email?: string) => ({
  userId,
  role,
  inOrg,
  username: `user-${userId.slice(-1)}`,
  avatar: null,
  joinedVia: role === 'owner' ? null : 'link',
  joinedAt: role === 'owner' ? null : '2026-01-01T00:00:00.000Z',
  ...(email ? { email } : {}),
});

const listResult = (spaces: unknown[], truncated = false) => ({
  data: { spaces, truncated },
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.search = {};
  mocks.useOrgSpaces.mockReturnValue(
    listResult([
      {
        id: SPACE_ID,
        name: 'Platform',
        description: null,
        owner: person(OWNER_ID, 'owner', true, 'owner@acme.com'),
        memberCount: 2,
        orgMemberCount: 1,
        domainCount: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ])
  );
  mocks.useOrgSpace.mockImplementation((_orgId: string, id: string | null) => ({
    data: id
      ? {
          space: {
            id,
            name: 'Platform',
            description: 'Team space',
            createdAt: '2026-01-01T00:00:00.000Z',
            owner: person(OWNER_ID, 'owner', true, 'owner@acme.com'),
            members: [person(GUEST_ID, 'member', false)],
          },
          domains: [{ id: 'd1', domain: 'acme.com', status: 'verified' }],
        }
      : undefined,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }));
});

describe('OrgSpacesTab', () => {
  it('renders a row per Space with the in-org member count', () => {
    renderTab();
    const row = within(screen.getByTestId('org-spaces-table')).getByTestId(`org-spaces-row-${SPACE_ID}`);
    expect(row).toHaveTextContent('Platform');
    expect(row).toHaveTextContent('2 (1 in this org)');
  });

  it('shows an empty state when the org has no Spaces', () => {
    mocks.useOrgSpaces.mockReturnValue(listResult([]));
    renderTab();
    expect(screen.getByText('No Spaces yet')).toBeInTheDocument();
  });

  it('notes a truncated list', () => {
    mocks.useOrgSpaces.mockReturnValue(listResult([], true));
    renderTab();
    expect(screen.getByTestId('org-spaces-truncated')).toBeInTheDocument();
  });

  it('puts the selected Space in the URL on row activation', () => {
    renderTab();
    fireEvent.click(screen.getByTestId(`org-spaces-row-${SPACE_ID}`));
    const call = mocks.navigate.mock.calls.at(-1)?.[0] as { search: (prev: Record<string, unknown>) => unknown };
    expect(call.search({ tab: 'spaces' })).toEqual({ tab: 'spaces', space: SPACE_ID });
  });

  it('opens the detail from ?space=, marks org members and shows an email only where present', () => {
    mocks.search = { tab: 'spaces', space: SPACE_ID };
    renderTab();
    const detail = screen.getByTestId('org-space-detail');
    expect(within(detail).getByTestId(`org-space-in-org-${OWNER_ID}`)).toBeInTheDocument();
    expect(within(detail).queryByTestId(`org-space-in-org-${GUEST_ID}`)).toBeNull();
    expect(within(detail).getByTestId(`org-space-member-${OWNER_ID}`)).toHaveTextContent('owner@acme.com');
    expect(within(detail).getByTestId(`org-space-member-${GUEST_ID}`)).toHaveTextContent('user-1');
    expect(within(detail).getByTestId(`org-space-member-${GUEST_ID}`)).not.toHaveTextContent('@');
    expect(within(detail).getByTestId('org-space-domains')).toHaveTextContent('acme.com');
  });

  it('closes the dialog with a not-found toast when the detail fetch is rejected with 400', () => {
    mocks.search = { tab: 'spaces', space: 'not-an-id' };
    mocks.useOrgSpace.mockReturnValue({
      data: undefined,
      isError: true,
      error: Object.assign(new Error('Bad Request'), { isAxiosError: true, response: { status: 400 } }),
      refetch: vi.fn(),
    });
    renderTab();
    expect(mocks.toastError).toHaveBeenCalledWith('That Space could not be found.', { id: 'org-space-not-found' });
    const call = mocks.navigate.mock.calls.at(-1)?.[0] as { search: (prev: Record<string, unknown>) => unknown };
    expect(call.search({ tab: 'spaces', space: 'not-an-id' })).toEqual({ tab: 'spaces', space: undefined });
    expect(screen.queryByText('This Space could not be loaded.')).toBeNull();
  });

  it('toasts and closes for a malformed id without fetching it', () => {
    mocks.search = { tab: 'spaces', space: 'abc' };
    mocks.useOrgSpace.mockReturnValue({ data: undefined, isError: false, error: null, refetch: vi.fn() });
    renderTab();
    expect(mocks.useOrgSpace).toHaveBeenCalledWith(expect.anything(), null);
    expect(mocks.toastError).toHaveBeenCalledWith('That Space could not be found.', { id: 'org-space-not-found' });
    const call = mocks.navigate.mock.calls.at(-1)?.[0] as { search: (prev: Record<string, unknown>) => unknown };
    expect(call.search({ tab: 'spaces', space: 'abc' })).toEqual({ tab: 'spaces', space: undefined });
  });

  it('renders the detail when the returned id differs in case from the URL id', () => {
    mocks.search = { tab: 'spaces', space: SPACE_ID.toUpperCase() };
    mocks.useOrgSpace.mockImplementation((_orgId: string, id: string | null) => ({
      data: id && {
        space: {
          id: id.toLowerCase(),
          name: 'Platform',
          description: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          owner: person(OWNER_ID, 'owner', true),
          members: [],
        },
        domains: [],
      },
      isError: false,
      error: null,
      refetch: vi.fn(),
    }));
    renderTab();
    expect(within(screen.getByTestId('org-space-detail')).getByTestId('org-space-name')).toHaveTextContent('Platform');
  });

  it('offers no mutation buttons in the table or the detail', () => {
    mocks.search = { tab: 'spaces', space: SPACE_ID };
    renderTab();
    const detail = screen.getByTestId('org-space-detail');
    const labels = [
      ...screen.getByTestId('org-spaces-tab').querySelectorAll('button'),
      ...detail.querySelectorAll('button'),
    ]
      .map(button => `${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`)
      .join(' ');
    expect(labels).not.toMatch(/remove|delete|transfer|invite|add/i);
  });
});
