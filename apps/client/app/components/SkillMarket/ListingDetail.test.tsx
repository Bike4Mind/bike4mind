import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ListingDetail as ListingDetailData } from '@client/app/hooks/data/skillMarket';
import { SKILL_MD_THIRD_PARTY_NOTE } from '@bike4mind/common/utils/skillMd';
import ListingDetail from './ListingDetail';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

const hooks = vi.hoisted(() => ({
  detail: vi.fn(),
  mutation: () => ({ isPending: false, mutateAsync: vi.fn() }),
  submit: vi.fn(),
  pull: vi.fn(),
  propose: vi.fn(),
  decide: vi.fn(),
  me: undefined as
    { organizations: Array<{ id: string; name: string }>; spaces?: Array<{ id: string; name: string }> } | undefined,
}));

vi.mock('@client/app/hooks/data/skillMarket', () => ({
  conflictInfo: (e: { conflict?: { code?: string } }) => e.conflict ?? null,
  isOverwriteConflict: (e: { code?: string }) => e.code === 'stale_base' || e.code === 'pending_by_other',
  useSubmitNewVersion: () => ({ isPending: false, mutateAsync: hooks.submit }),
  usePullLiveVersion: () => ({ isPending: false, mutateAsync: hooks.pull }),
  useProposeUpdate: () => ({ isPending: false, mutateAsync: hooks.propose }),
  useDecideProposal: () => ({ isPending: false, mutateAsync: hooks.decide }),
  useListingDetail: hooks.detail,
  useImportListing: hooks.mutation,
  useRateListing: hooks.mutation,
  useReportListing: hooks.mutation,
  useModerateListing: hooks.mutation,
  useMarketMe: () => ({ data: hooks.me }),
}));
vi.mock('@client/app/components/SkillsManagement/ClaudeCodeMarketplaceTab', () => ({
  default: (props: unknown) => <div data-testid="marketplace-tab-props">{JSON.stringify(props)}</div>,
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const snapshot = {
  name: 'review-pr',
  description: 'Review a PR',
  body: 'Review $ARGUMENTS.',
  allowedTools: [],
};

const makeData = (overrides: Partial<ListingDetailData> = {}): ListingDetailData => ({
  listing: {
    id: 'l1',
    name: 'review-pr',
    description: 'Review a PR',
    authorName: 'a Bike4Mind user',
    visibility: 'unlisted',
    status: 'approved',
    hiddenByReports: false,
    shareToken: 'secret',
    autoChecked: true,
    riskTier: 'clean',
    ratingAvg: 5,
    ratingCount: 1,
    importCount: 2,
    currentVersion: 1,
    tags: [],
  },
  version: { id: 'v1', version: 1, snapshot, createdAt: '2026-01-01' } as ListingDetailData['version'],
  ratings: [],
  myImport: null,
  viewer: {
    isAuthor: false,
    canReview: false,
    canDelist: false,
    canRestore: false,
    canImport: true,
    canRate: false,
  },
  similar: [],
  ...overrides,
});

const writeText = vi.fn();

const renderListing = (data: ListingDetailData, token = 'secret') => {
  hooks.detail.mockReturnValue({ data, isLoading: false, isError: false });
  return render(
    <CssVarsProvider theme={appTheme}>
      <ListingDetail listingId="l1" token={token} />
    </CssVarsProvider>
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  hooks.me = undefined;
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

describe('ListingDetail header', () => {
  it('names the page after the listing and pluralizes the import count', () => {
    const base = makeData();
    renderListing({ ...base, listing: { ...base.listing, importCount: 1 } });
    expect(document.title).toBe('review-pr | Skill Market');
    expect(screen.getByText(/1 import$/)).toBeInTheDocument();
  });

  it('keeps the plural for other counts', () => {
    renderListing(makeData());
    expect(screen.getByText(/2 imports$/)).toBeInTheDocument();
  });
});

describe('ListingDetail Claude Code tools card', () => {
  it('lists the Claude Code tools the skill declares', () => {
    const version = {
      ...makeData().version!,
      snapshot: { ...snapshot, claudeCodeAllowedTools: ['Bash(git:*)', 'Read'] },
    };
    renderListing(makeData({ version }));
    const card = screen.getByTestId('market-claude-code-tools');
    expect(card).toHaveTextContent('Bash(git:*)');
    expect(card).toHaveTextContent('Read');
  });

  it('omits the card when the skill declares none', () => {
    renderListing(makeData());
    expect(screen.queryByTestId('market-claude-code-tools')).not.toBeInTheDocument();
  });
});

describe('ListingDetail "Use in Claude Code"', () => {
  it('exports the reviewed version without the unlisted share token', async () => {
    renderListing(makeData());
    fireEvent.click(screen.getByTestId('skill-claude-code-btn'));
    fireEvent.click(await screen.findByTestId('skill-claude-code-copy-cmd'));

    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const command: string = writeText.mock.calls[0][0];
    expect(command).toContain(`${window.location.origin}/skills/market/l1`);
    expect(command).toContain('Review $ARGUMENTS.');
    expect(command).not.toContain('secret');
    expect(command).not.toContain('token=');
    expect(command).toContain(SKILL_MD_THIRD_PARTY_NOTE);
    expect(screen.getByText(/third-party skill/)).toBeInTheDocument();
    expect(screen.getByTestId('skill-claude-code-import-hint')).toBeInTheDocument();
  });

  it('treats the author as the owner: no third-party framing and no import hint', async () => {
    renderListing(makeData({ viewer: { ...makeData().viewer, isAuthor: true, canImport: false, canDelist: true } }));
    fireEvent.click(screen.getByTestId('skill-claude-code-btn'));
    fireEvent.click(await screen.findByTestId('skill-claude-code-copy-cmd'));

    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0][0]).not.toContain(SKILL_MD_THIRD_PARTY_NOTE);
    expect(screen.queryByText(/third-party skill/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('skill-claude-code-import-hint')).not.toBeInTheDocument();
  });

  it('hides the import hint when the viewer cannot import the listing', () => {
    renderListing(makeData({ viewer: { ...makeData().viewer, canImport: false } }));
    fireEvent.click(screen.getByTestId('skill-claude-code-btn'));
    expect(screen.getByText(/third-party skill/)).toBeInTheDocument();
    expect(screen.queryByTestId('skill-claude-code-import-hint')).not.toBeInTheDocument();
  });

  it('hides the export when the listing has no reviewed snapshot', () => {
    renderListing(makeData({ version: null }));
    expect(screen.queryByTestId('skill-claude-code-btn')).not.toBeInTheDocument();
  });

  it('hides the import hint once the viewer has imported the skill', () => {
    renderListing(
      makeData({ myImport: { version: 1, skill: { id: 's1', name: 'review-pr' } } as ListingDetailData['myImport'] })
    );
    fireEvent.click(screen.getByTestId('skill-claude-code-btn'));
    expect(screen.getByTestId('skill-claude-code-dialog')).toBeInTheDocument();
    expect(screen.queryByTestId('skill-claude-code-import-hint')).not.toBeInTheDocument();
  });

  it('passes the org listing name to the team marketplace tab', () => {
    hooks.me = { organizations: [{ id: 'org1', name: 'Acme Labs' }] };
    const data = makeData();
    renderListing(
      makeData({
        listing: {
          ...data.listing,
          name: 'Hello Team',
          visibility: 'organization',
          organizationId: 'org1',
          claudePluginName: 'hello-team-abc123',
        },
      })
    );
    fireEvent.click(screen.getByTestId('skill-claude-code-btn'));
    fireEvent.click(screen.getByTestId('skill-claude-code-tab-marketplace'));
    expect(JSON.parse(screen.getByTestId('marketplace-tab-props').textContent ?? '')).toEqual({
      owner: { kind: 'organization', id: 'org1', name: 'Acme Labs' },
      pluginName: 'hello-team-abc123',
      skillName: 'Hello Team',
    });
  });

  it('passes a Space listing to the team marketplace tab with the Space as owner', () => {
    hooks.me = { organizations: [], spaces: [{ id: 'sp1', name: 'Platform' }] };
    const data = makeData();
    renderListing(
      makeData({
        listing: {
          ...data.listing,
          name: 'Hello Team',
          visibility: 'space',
          spaceId: 'sp1',
          claudePluginName: 'hello-team-abc123',
        },
      })
    );
    fireEvent.click(screen.getByTestId('skill-claude-code-btn'));
    fireEvent.click(screen.getByTestId('skill-claude-code-tab-marketplace'));
    expect(JSON.parse(screen.getByTestId('marketplace-tab-props').textContent ?? '').owner).toEqual({
      kind: 'space',
      id: 'sp1',
      name: 'Platform',
    });
  });
});

describe('ListingDetail review chip', () => {
  const reviewed = (selfApproved?: boolean) => {
    const base = makeData();
    return makeData({
      listing: { ...base.listing, autoChecked: false },
      version: { ...base.version!, ...(selfApproved === undefined ? {} : { selfApproved }) },
    });
  };

  it('says a person reviewed a version approved by someone else', () => {
    renderListing(reviewed(false));
    expect(screen.getByText('Reviewed by a person')).toBeInTheDocument();
    expect(screen.queryByText('Self-approved by the submitter')).not.toBeInTheDocument();
  });

  it('says self-approved when the author approved their own version', () => {
    renderListing(reviewed(true));
    expect(screen.getByText('Self-approved by the submitter')).toBeInTheDocument();
    expect(screen.queryByText('Reviewed by a person')).not.toBeInTheDocument();
  });
});

describe('ListingDetail scan tier chip', () => {
  it('labels the tier as a scan result for the author of a person-approved version', () => {
    const base = makeData();
    renderListing(
      makeData({
        listing: { ...base.listing, autoChecked: false, riskTier: 'review' },
        version: { ...base.version!, reviewStatus: 'approved' },
        viewer: { ...base.viewer, isAuthor: true },
      })
    );
    expect(screen.getByText('Reviewed by a person')).toBeInTheDocument();
    expect(screen.getByTestId('market-tier-review')).toHaveTextContent('Scan: needs a look');
  });
});

describe('ListingDetail report dialog Escape handling', () => {
  const openReportDialog = async (user: ReturnType<typeof userEvent.setup>) => {
    renderListing(makeData());
    await user.click(screen.getByTestId('market-report-btn'));
    expect(screen.getByTestId('market-report-dialog')).toBeInTheDocument();
  };

  it('closes only the open reason list, then the dialog on a second Escape', async () => {
    const user = userEvent.setup();
    await openReportDialog(user);
    await user.click(screen.getByTestId('market-report-reason'));
    expect(screen.getByTestId('market-report-reason')).toHaveAttribute('aria-expanded', 'true');

    await user.keyboard('{Escape}');
    expect(screen.getByTestId('market-report-reason')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('market-report-dialog')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('market-report-dialog')).not.toBeInTheDocument());
  });

  it('closes the dialog on Escape when the reason list is closed', async () => {
    const user = userEvent.setup();
    await openReportDialog(user);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('market-report-dialog')).not.toBeInTheDocument());
  });
});

describe('ListingDetail co-maintainer actions', () => {
  const maintainerData = (locallyModified = true, matchesListing?: boolean) =>
    makeData({
      myImport: {
        version: 1,
        skill: { id: 'copy-1', name: 'review-pr' },
        locallyModified,
        ...(matchesListing === undefined ? {} : { matchesListing }),
      },
      viewer: { ...makeData().viewer, canImport: false, canSubmitVersion: true },
    });

  beforeEach(() => {
    hooks.submit.mockReset();
    hooks.pull.mockReset();
  });

  it('offers Submit as new version only for an edited copy', () => {
    renderListing(maintainerData(false));
    expect(screen.queryByTestId('market-submit-from-copy-btn')).not.toBeInTheDocument();
  });

  it('hides Submit as new version once the copy matches the live or waiting version', () => {
    renderListing(maintainerData(true, true));
    expect(screen.queryByTestId('market-submit-from-copy-btn')).not.toBeInTheDocument();
  });

  it('submits the edited copy', async () => {
    hooks.submit.mockResolvedValue({ version: { version: 2 } });
    renderListing(maintainerData());
    fireEvent.click(screen.getByTestId('market-submit-from-copy-btn'));
    await waitFor(() => expect(hooks.submit).toHaveBeenCalledWith({ listingId: 'l1', fromSkillId: 'copy-1' }));
    expect(toast.success).toHaveBeenCalled();
    expect(screen.queryByTestId('market-overwrite-dialog')).not.toBeInTheDocument();
  });

  it('asks before overwriting on a conflict, then resubmits with overwrite', async () => {
    hooks.submit
      .mockRejectedValueOnce(Object.assign(new Error('Dana published v2 since your base.'), { code: 'stale_base' }))
      .mockResolvedValueOnce({ version: { version: 3 } });
    renderListing(maintainerData());
    fireEvent.click(screen.getByTestId('market-submit-from-copy-btn'));
    expect(await screen.findByTestId('market-overwrite-message')).toHaveTextContent('Dana published v2');
    expect(hooks.submit).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('market-overwrite-confirm'));
    await waitFor(() => expect(hooks.submit).toHaveBeenCalledTimes(2));
    expect(hooks.submit).toHaveBeenLastCalledWith({ listingId: 'l1', fromSkillId: 'copy-1', overwrite: true });
  });

  const behindAuthor = (sourceModified?: boolean) =>
    makeData({
      viewer: {
        ...makeData().viewer,
        isAuthor: true,
        canImport: false,
        liveBehindAuthor: true,
        ...(sourceModified === undefined ? {} : { sourceModified }),
      },
    });

  it('confirms before pulling when the source skill was modified, and pulls on confirm', async () => {
    hooks.pull.mockResolvedValue({ skill: { id: 's1', name: 'review-pr' }, version: 2 });
    renderListing(behindAuthor(true));
    fireEvent.click(screen.getByTestId('market-pull-live-btn'));
    expect(hooks.pull).not.toHaveBeenCalled();
    expect(screen.getByTestId('market-pull-live-dialog')).toHaveTextContent('body, description, tools and files');
    fireEvent.click(screen.getByTestId('market-pull-live-confirm'));
    await waitFor(() => expect(hooks.pull).toHaveBeenCalledWith({ listingId: 'l1', confirmed: true }));
  });

  it('opens the confirm dialog on a source_changed refusal and resends with confirmed', async () => {
    hooks.pull
      .mockRejectedValueOnce(Object.assign(new Error('Your skill has edits'), { conflict: { code: 'source_changed' } }))
      .mockResolvedValueOnce({ skill: { id: 's1', name: 'review-pr' }, version: 2 });
    renderListing(behindAuthor(false));
    fireEvent.click(screen.getByTestId('market-pull-live-btn'));
    expect(await screen.findByTestId('market-pull-live-dialog')).toBeInTheDocument();
    expect(hooks.pull).toHaveBeenLastCalledWith({ listingId: 'l1' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('market-pull-live-confirm'));
    await waitFor(() => expect(hooks.pull).toHaveBeenCalledTimes(2));
    expect(hooks.pull).toHaveBeenLastCalledWith({ listingId: 'l1', confirmed: true });
  });

  it('confirms when it is unknown whether the source skill was modified', () => {
    renderListing(behindAuthor());
    fireEvent.click(screen.getByTestId('market-pull-live-btn'));
    expect(screen.getByTestId('market-pull-live-dialog')).toBeInTheDocument();
    expect(hooks.pull).not.toHaveBeenCalled();
  });

  it('pulls without a confirm when the source skill is unmodified', async () => {
    hooks.pull.mockResolvedValue({ skill: { id: 's1', name: 'review-pr' }, version: 2 });
    renderListing(behindAuthor(false));
    fireEvent.click(screen.getByTestId('market-pull-live-btn'));
    await waitFor(() => expect(hooks.pull).toHaveBeenCalledWith({ listingId: 'l1' }));
    expect(screen.queryByTestId('market-pull-live-dialog')).not.toBeInTheDocument();
  });

  it('hides pull-live from an author who is current', () => {
    renderListing(makeData({ viewer: { ...makeData().viewer, isAuthor: true, canImport: false } }));
    expect(screen.queryByTestId('market-pull-live-btn')).not.toBeInTheDocument();
  });

  it('names the maintainer who published the live version', () => {
    const version = { ...makeData().version!, version: 2, submittedByName: 'Dana' };
    renderListing(makeData({ version }));
    expect(screen.getByTestId('market-listing-submitter')).toHaveTextContent('v2 published by Dana');
  });
});

describe('ListingDetail propose an update', () => {
  const memberData = (viewer: Partial<ListingDetailData['viewer']> = {}) =>
    makeData({
      myImport: { version: 1, skill: { id: 'copy-1', name: 'review-pr' }, locallyModified: true },
      viewer: { ...makeData().viewer, canImport: false, canPropose: true, ...viewer },
    });

  beforeEach(() => {
    hooks.propose.mockReset();
    hooks.decide.mockReset();
  });

  it('hides the propose button when the viewer cannot propose', () => {
    renderListing(makeData({ myImport: { version: 1, skill: { id: 'copy-1', name: 'x' }, locallyModified: true } }));
    expect(screen.queryByTestId('market-propose-btn')).not.toBeInTheDocument();
  });

  it('sends the edited copy with the note', async () => {
    hooks.propose.mockResolvedValue({ id: 'p1' });
    renderListing(memberData());
    fireEvent.click(screen.getByTestId('market-propose-btn'));
    fireEvent.change(screen.getByTestId('market-propose-note'), { target: { value: ' tighter wording ' } });
    fireEvent.click(screen.getByTestId('market-propose-submit-btn'));
    await waitFor(() =>
      expect(hooks.propose).toHaveBeenCalledWith({ listingId: 'l1', skillId: 'copy-1', note: 'tighter wording' })
    );
    expect(toast.success).toHaveBeenCalled();
    expect(screen.queryByTestId('market-propose-dialog')).not.toBeInTheDocument();
  });

  it('sends no note key when the note is blank', async () => {
    hooks.propose.mockResolvedValue({ id: 'p1' });
    renderListing(memberData());
    fireEvent.click(screen.getByTestId('market-propose-btn'));
    fireEvent.click(screen.getByTestId('market-propose-submit-btn'));
    await waitFor(() => expect(hooks.propose).toHaveBeenCalledWith({ listingId: 'l1', skillId: 'copy-1' }));
  });

  it('shows the open proposal and withdraws it', async () => {
    hooks.decide.mockResolvedValue({ id: 'p1' });
    renderListing(memberData({ myOpenProposal: { id: 'p1', status: 'open', createdAt: '2026-01-01' } }));
    expect(screen.getByTestId('market-propose-status')).toBeInTheDocument();
    expect(screen.getByTestId('market-propose-btn')).toHaveTextContent('Replace my proposal');
    fireEvent.click(screen.getByTestId('market-propose-withdraw-btn'));
    await waitFor(() => expect(hooks.decide).toHaveBeenCalledWith({ proposalId: 'p1', action: 'withdraw' }));
  });

  it('keeps withdraw reachable when the copy is gone or the viewer can no longer propose', async () => {
    hooks.decide.mockResolvedValue({ id: 'p1' });
    renderListing(
      makeData({
        myImport: { version: 1, skill: null, locallyModified: false },
        viewer: {
          ...makeData().viewer,
          canPropose: false,
          myOpenProposal: { id: 'p1', status: 'open', createdAt: '2026-01-01' },
        },
      })
    );
    expect(screen.queryByTestId('market-propose-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('market-propose-withdraw-btn'));
    await waitFor(() => expect(hooks.decide).toHaveBeenCalledWith({ proposalId: 'p1', action: 'withdraw' }));
  });
});
