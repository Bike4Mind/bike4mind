// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  listings: [] as unknown[],
  maintained: [] as unknown[],
  deleteMutate: vi.fn(),
  submitMutate: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: vi.fn() }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'u1' } }) }));
vi.mock('@client/app/hooks/data/skills', () => ({ useGetSkills: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/data/skillMarket', () => ({
  useMarketMe: () => ({ data: { spaces: [] } }),
  useMyListings: () => ({ data: h.listings, isLoading: false, isError: false }),
  useMaintainedListings: () => ({ data: h.maintained }),
  isOverwriteConflict: (e: { code?: string }) => e.code === 'stale_base' || e.code === 'pending_by_other',
  useRescanVersion: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSubmitNewVersion: () => ({ mutateAsync: h.submitMutate, isPending: false }),
  useWithdrawListing: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteListing: () => ({ mutateAsync: h.deleteMutate, isPending: false }),
}));
vi.mock('@client/app/components/SkillMarket/PublishDialog', () => ({ default: () => null }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import MyListingsPage from './mine';

const appTheme = extendTheme({ ...getThemeConfig() });

const listing = (name: string, extra: Record<string, unknown> = {}) => ({
  id: `id-${name}`,
  name,
  status: 'withdrawn',
  visibility: 'public',
  hiddenByReports: false,
  ratingAvg: 0,
  ratingCount: 0,
  importCount: 0,
  versions: [],
  ...extra,
});

const renderPage = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <MyListingsPage />
    </CssVarsProvider>
  );

describe('MyListingsPage permanent delete', () => {
  beforeEach(() => {
    h.deleteMutate.mockReset().mockResolvedValue(undefined);
    h.listings = [
      listing('gone'),
      listing('live', { status: 'approved' }),
      listing('held', { status: 'in_review' }),
      listing('takedown', { status: 'delisted' }),
      listing('reported', { hiddenByReports: true }),
    ];
  });

  it('offers Delete permanently on a withdrawn listing only', () => {
    renderPage();
    expect(screen.getByTestId('market-mine-delete-gone')).toBeInTheDocument();
    for (const name of ['live', 'held', 'takedown', 'reported']) {
      expect(screen.queryByTestId(`market-mine-delete-${name}`)).toBeNull();
    }
  });

  it('deletes after the confirm and does nothing when it is declined', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderPage();
    fireEvent.click(screen.getByTestId('market-mine-delete-gone'));
    expect(h.deleteMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('market-mine-delete-gone'));
    await waitFor(() => expect(h.deleteMutate).toHaveBeenCalledWith('id-gone'));
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});

describe('MyListingsPage maintaining', () => {
  beforeEach(() => {
    h.listings = [];
    h.maintained = [
      listing('team-skill', {
        status: 'approved',
        visibility: 'space',
        authorName: 'Robin',
        versions: [
          {
            id: 'v2',
            version: 2,
            createdAt: '2026-01-02',
            submittedByName: 'Dana',
            reviewStatus: 'auto_approved',
            scanStatus: 'passed',
            scanFindings: [],
          },
        ],
      }),
    ];
  });

  it('lists listings the user administers without submit or withdraw, and names the submitter', () => {
    renderPage();
    const section = screen.getByTestId('market-mine-maintaining');
    expect(section).toHaveTextContent('team-skill');
    expect(screen.queryByTestId('market-mine-resubmit-team-skill')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(screen.getByTestId('market-mine-version-submitter-2')).toHaveTextContent('by Dana');
  });

  it('shows the import hint only for a live, visible listing', () => {
    renderPage();
    expect(screen.getByTestId('market-mine-maintain-hint-team-skill')).toHaveTextContent('import it');
    h.maintained = [listing('quiet', { status: 'in_review', visibility: 'space' })];
    cleanup();
    renderPage();
    expect(screen.getByTestId('market-mine-maintain-hint-quiet')).toHaveTextContent('no live version to build on');
    h.maintained = [listing('hidden', { status: 'approved', visibility: 'space', hiddenByReports: true })];
    cleanup();
    renderPage();
    expect(screen.getByTestId('market-mine-maintain-hint-hidden')).toHaveTextContent('no live version to build on');
  });

  it('offers Retry scan only to the listing author or the version submitter', () => {
    const errored = (submittedByUserId?: string) => ({
      id: 've',
      version: 3,
      createdAt: '2026-01-03',
      scanStatus: 'error',
      reviewStatus: 'not_required',
      scanFindings: [],
      ...(submittedByUserId ? { submittedByUserId } : {}),
    });
    const withVersion = (v: ReturnType<typeof errored>, authorUserId: string) => [
      listing('team-skill', { status: 'approved', visibility: 'space', authorUserId, versions: [v] }),
    ];
    h.maintained = withVersion(errored('someone-else'), 'author-1');
    renderPage();
    fireEvent.click(screen.getByTestId('market-mine-version-3'));
    expect(screen.queryByTestId('market-rescan-btn')).toBeNull();
    cleanup();

    h.maintained = withVersion(errored('u1'), 'author-1');
    renderPage();
    fireEvent.click(screen.getByTestId('market-mine-version-3'));
    expect(screen.getByTestId('market-rescan-btn')).toBeInTheDocument();
    cleanup();

    h.maintained = withVersion(errored(), 'u1');
    renderPage();
    fireEvent.click(screen.getByTestId('market-mine-version-3'));
    expect(screen.getByTestId('market-rescan-btn')).toBeInTheDocument();
  });

  it('omits the section when there is nothing to maintain', () => {
    h.maintained = [];
    renderPage();
    expect(screen.queryByTestId('market-mine-maintaining')).toBeNull();
  });
});

describe('MyListingsPage overwrite confirm', () => {
  beforeEach(() => {
    h.maintained = [];
    h.submitMutate.mockReset();
    h.listings = [listing('mine', { status: 'approved' })];
  });

  const version = { version: 3, reviewStatus: 'auto_approved' };

  it('retries with overwrite after the user confirms a stale_base conflict', async () => {
    h.submitMutate
      .mockRejectedValueOnce(Object.assign(new Error('Dana published v2'), { code: 'stale_base' }))
      .mockResolvedValueOnce({ version });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPage();
    fireEvent.click(screen.getByTestId('market-mine-resubmit-mine'));
    await waitFor(() => expect(h.submitMutate).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenCalled();
    expect(h.submitMutate).toHaveBeenNthCalledWith(1, { listingId: 'id-mine' });
    expect(h.submitMutate).toHaveBeenNthCalledWith(2, { listingId: 'id-mine', overwrite: true });
  });

  it('does not retry when the user declines', async () => {
    h.submitMutate.mockRejectedValueOnce(Object.assign(new Error('pending'), { code: 'pending_by_other' }));
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderPage();
    fireEvent.click(screen.getByTestId('market-mine-resubmit-mine'));
    await waitFor(() => expect(h.submitMutate).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(h.submitMutate).toHaveBeenCalledTimes(1);
  });
});

describe('MyListingsPage open proposals', () => {
  it('shows a count chip only when a listing has open proposals', () => {
    h.listings = [
      listing('busy', { status: 'approved', openProposals: 2 }),
      listing('quiet', { status: 'approved', openProposals: 0 }),
    ];
    renderPage();
    expect(screen.getByTestId('market-mine-busy')).toHaveTextContent('2 open proposals');
    expect(screen.getByTestId('market-mine-quiet')).not.toHaveTextContent('open proposal');
  });
});

describe('MyListingsPage withdrawn listing', () => {
  const approvedVersion = {
    id: 'ver-1',
    version: 2,
    scanStatus: 'passed',
    reviewStatus: 'approved',
    scanFindings: [],
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('hides the live chip and marks an approved version as was live once withdrawn', () => {
    h.listings = [
      listing('gone', { currentVersion: 2, versions: [approvedVersion] }),
      listing('open', { status: 'approved', currentVersion: 2, versions: [approvedVersion] }),
    ];
    renderPage();
    const gone = screen.getByTestId('market-mine-gone');
    const open = screen.getByTestId('market-mine-open');
    expect(gone).not.toHaveTextContent('live: v2');
    expect(gone).toHaveTextContent('Was live');
    expect(open).toHaveTextContent('live: v2');
    expect(open).not.toHaveTextContent('Was live');
  });
});
