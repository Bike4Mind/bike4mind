// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  me: {
    isReviewer: false,
    isAdmin: false,
    organizations: [] as unknown[],
    canDecideProposals: undefined as boolean | undefined,
  },
  reports: [] as unknown[],
  proposals: [] as unknown[],
  decide: vi.fn(),
  refetch: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn(), useSearch: () => ({}) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: vi.fn() }));
vi.mock('@client/app/hooks/data/skillMarket', () => ({
  useMarketMe: () => ({ data: h.me, isLoading: false }),
  useReviewQueue: (filter: string) => ({
    data: filter === 'reports' ? h.reports : [],
    isLoading: false,
    isError: false,
  }),
  isOverwriteConflict: (e: { code?: string }) => e.code === 'stale_base' || e.code === 'pending_by_other',
  isProposalChanged: (e: { code?: string }) => e.code === 'proposal_changed',
  useProposalQueue: () => ({ data: h.proposals, isLoading: false, isError: false, refetch: h.refetch }),
  useDecideProposal: () => ({ mutateAsync: h.decide, isPending: false }),
  useReviewVersion: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useModerateListing: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import ReviewQueuePage from './review';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderPage = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ReviewQueuePage />
    </CssVarsProvider>
  );

describe('ReviewQueuePage access', () => {
  beforeEach(() => {
    h.me = { isReviewer: false, isAdmin: false, organizations: [] };
    h.reports = [];
    h.proposals = [];
    h.decide.mockReset();
  });

  it('shows the no-access state to a non-reviewer', () => {
    renderPage();
    expect(screen.getByText('Reviewers only')).toBeInTheDocument();
    expect(screen.queryByTestId('market-review-page')).toBeNull();
  });

  it('hides the Legacy tab from a reviewer who is not an admin', () => {
    h.me = { isReviewer: true, isAdmin: false, organizations: [] };
    renderPage();
    expect(screen.getByTestId('market-review-tab-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('market-review-tab-legacy')).toBeNull();
  });

  it('shows the Legacy tab to an admin', () => {
    h.me = { isReviewer: true, isAdmin: true, organizations: [] };
    renderPage();
    expect(screen.getByTestId('market-review-tab-legacy')).toBeInTheDocument();
  });
});

describe('ReviewQueuePage reports tab', () => {
  const item = (name: string, count: number, countingCount: number) => ({
    listing: { id: `id-${name}`, name, description: 'd', hiddenByReports: false },
    count,
    countingCount,
    reports: [],
  });

  it('shows how many reports count toward auto-hide when some do not', () => {
    h.me = { isReviewer: true, isAdmin: false, organizations: [] };
    h.reports = [item('mixed', 3, 2), item('all-count', 2, 2)];
    renderPage();
    fireEvent.click(screen.getByTestId('market-review-tab-reports'));
    expect(screen.getByTestId('market-report-item-mixed')).toHaveTextContent('3 reports (2 count toward auto-hide)');
    expect(screen.getByTestId('market-report-item-all-count')).toHaveTextContent('2 reports');
    expect(screen.getByTestId('market-report-item-all-count')).not.toHaveTextContent('count toward auto-hide');
  });
});

describe('ReviewQueuePage proposals tab', () => {
  const proposal = (id: string) => ({
    proposal: {
      id,
      proposerName: 'Dana',
      note: 'clearer steps',
      createdAt: '2026-01-01',
      contentHash: 'hash-1',
      snapshot: {
        name: 'review-pr',
        description: 'd',
        body: 'new body',
        allowedTools: ['web_fetch'],
        disableModelInvocation: true,
        files: [{ path: 'scripts/run.sh', content: 'echo hi' }],
      },
    },
    listing: { id: 'l1', name: 'review-pr', visibility: 'organization' },
    live: { version: 2, body: 'old body', description: 'd', allowedTools: [], claudeCodeAllowedTools: [] },
    baseVersion: 1,
    stale: true,
  });

  beforeEach(() => {
    h.me = { isReviewer: true, isAdmin: false, organizations: [] };
    h.proposals = [proposal('p1')];
    h.decide.mockReset();
    h.refetch.mockReset();
  });

  const openTab = () => {
    renderPage();
    fireEvent.click(screen.getByTestId('market-review-tab-proposals'));
  };

  it('lists the proposal with its stale flag and the proposer note', () => {
    openTab();
    expect(screen.getByTestId('market-proposal-item-p1')).toHaveTextContent('clearer steps');
    expect(screen.getByTestId('market-proposal-stale')).toBeInTheDocument();
  });

  it('accepts a proposal', async () => {
    h.decide.mockResolvedValue({});
    openTab();
    fireEvent.click(screen.getByTestId('market-proposal-accept-btn'));
    await waitFor(() =>
      expect(h.decide).toHaveBeenCalledWith({ proposalId: 'p1', action: 'accept', contentHash: 'hash-1' })
    );
  });

  it('asks before overwriting, then accepts with overwrite', async () => {
    h.decide
      .mockRejectedValueOnce(Object.assign(new Error('Dana published v3.'), { code: 'stale_base' }))
      .mockResolvedValueOnce({});
    openTab();
    fireEvent.click(screen.getByTestId('market-proposal-accept-btn'));
    expect(await screen.findByTestId('market-proposal-overwrite-prompt')).toHaveTextContent('Dana published v3.');
    fireEvent.click(screen.getByTestId('market-proposal-overwrite-confirm'));
    await waitFor(() =>
      expect(h.decide).toHaveBeenLastCalledWith({
        proposalId: 'p1',
        action: 'accept',
        contentHash: 'hash-1',
        overwrite: true,
      })
    );
  });

  it('requires a note to decline', async () => {
    h.decide.mockResolvedValue({});
    openTab();
    expect(screen.getByTestId('market-proposal-decline-btn')).toBeDisabled();
    fireEvent.change(screen.getByTestId('market-proposal-note'), { target: { value: 'not now' } });
    fireEvent.click(screen.getByTestId('market-proposal-decline-btn'));
    await waitFor(() =>
      expect(h.decide).toHaveBeenCalledWith({
        proposalId: 'p1',
        action: 'decline',
        contentHash: 'hash-1',
        note: 'not now',
      })
    );
  });

  it('shows the supporting files and only the fields that differ from the live version', () => {
    openTab();
    const card = screen.getByTestId('market-proposal-item-p1');
    expect(screen.getByTestId('market-supporting-file')).toHaveTextContent('scripts/run.sh');
    const changes = screen.getAllByTestId('market-proposal-field-change');
    expect(changes).toHaveLength(2);
    expect(changes[0]).toHaveTextContent('Disable model invocation');
    expect(changes[0]).toHaveTextContent('no -> yes');
    expect(changes[1]).toHaveTextContent('Allowed tools');
    expect(changes[1]).toHaveTextContent('none -> web_fetch');
    expect(card).not.toHaveTextContent('Description');
  });

  it('reloads the queue when the proposal changed under the reviewer', async () => {
    h.decide.mockRejectedValueOnce(Object.assign(new Error('Reload to review it.'), { code: 'proposal_changed' }));
    openTab();
    fireEvent.click(screen.getByTestId('market-proposal-accept-btn'));
    await waitFor(() => expect(h.refetch).toHaveBeenCalled());
    expect(screen.queryByTestId('market-proposal-overwrite-prompt')).toBeNull();
  });

  it('shows only proposals to a non-reviewer who has some to decide', () => {
    h.me = { isReviewer: false, isAdmin: false, organizations: [], canDecideProposals: true };
    renderPage();
    expect(screen.getByTestId('market-proposal-item-p1')).toBeInTheDocument();
    expect(screen.queryByTestId('market-review-tab-pending')).toBeNull();
  });

  it('shows the empty proposals state, not the reviewers-only gate, to a maintainer with none open', () => {
    h.me = { isReviewer: false, isAdmin: false, organizations: [], canDecideProposals: true };
    h.proposals = [];
    renderPage();
    expect(screen.getByText('No open proposals.')).toBeInTheDocument();
    expect(screen.queryByText('Reviewers only')).toBeNull();
  });

  it('lists added, removed and changed files against the live set, diffing the changed one', () => {
    const item = proposal('p1');
    item.live = {
      ...item.live,
      files: [
        { path: 'scripts/run.sh', content: 'echo old' },
        { path: 'references/gone.md', content: 'bye' },
        { path: 'references/same.md', content: 'same' },
      ],
    } as never;
    item.proposal.snapshot.files = [
      { path: 'scripts/run.sh', content: 'echo new' },
      { path: 'references/new.md', content: 'hello' },
      { path: 'references/same.md', content: 'same' },
    ];
    h.proposals = [item];
    openTab();
    expect(screen.getByTestId('market-proposal-file-added')).toHaveTextContent('+ references/new.md');
    expect(screen.getByTestId('market-proposal-file-removed')).toHaveTextContent('- references/gone.md');
    expect(screen.getByTestId('market-proposal-file-changed')).toHaveTextContent('~ scripts/run.sh');
    expect(screen.getByTestId('market-proposal-file-diff')).toHaveTextContent('echo new');
  });

  it('shows no file changes when the file sets match', () => {
    const item = proposal('p1');
    item.live = { ...item.live, files: [{ path: 'scripts/run.sh', content: 'echo hi' }] } as never;
    h.proposals = [item];
    openTab();
    expect(screen.queryByTestId('market-proposal-file-changes')).toBeNull();
  });
});
