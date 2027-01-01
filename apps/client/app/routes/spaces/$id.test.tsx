// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';

const mocks = vi.hoisted(() => ({
  space: undefined as { id: string; name: string; viewerRole: string } | undefined,
  confirm: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ id: 'space-1' }),
  useSearch: () => ({}),
  useRouter: () => ({}),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'user-1' } }) }));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => mocks.confirm }));
vi.mock('@client/app/hooks/useSpacesEnabled', () => ({ useSpacesEnabled: () => ({ enabled: true, ready: true }) }));
vi.mock('@client/app/hooks/data/spaces', () => ({
  useSpace: () => ({ data: mocks.space, isPending: !mocks.space, isError: false }),
  useLeaveSpace: () => ({ mutateAsync: vi.fn() }),
  useUpdateSpace: () => ({ mutateAsync: vi.fn() }),
  useDeleteSpace: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@client/app/components/spaces/SpaceMembersTab', () => ({ default: () => null }));
vi.mock('@client/app/components/spaces/SpaceInvitesTab', () => ({ default: () => null }));
vi.mock('@client/app/components/spaces/SpaceLinksTab', () => ({ default: () => null }));
vi.mock('@client/app/components/organizations/OrgDomainsTab', () => ({ default: () => null }));

import SpaceDetailPage from './$id';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderPage = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <SpaceDetailPage />
    </CssVarsProvider>
  );

describe('SpaceDetailPage document title', () => {
  beforeEach(() => {
    document.title = 'Bike4Mind';
  });

  afterEach(() => {
    mocks.space = undefined;
  });

  it('separates the space name from the Space suffix', () => {
    mocks.space = { id: 'space-1', name: 'Design', viewerRole: 'owner' };
    renderPage();
    expect(document.title).toBe('Design | Space');
  });

  it('keeps the previous title while the space is still loading', () => {
    renderPage();
    expect(document.title).toBe('Bike4Mind');
  });
});

describe('SpaceDetailPage leave confirmation', () => {
  afterEach(() => {
    mocks.space = undefined;
  });

  it('says leaving also loses what was shared with the Space', () => {
    mocks.space = { id: 'space-1', name: 'Design', viewerRole: 'member' };
    renderPage();
    fireEvent.click(screen.getByTestId('space-leave-btn'));
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        description:
          'You will lose access to Design and anything shared with this space, including notebooks, agents and data lakes.',
      })
    );
  });
});
