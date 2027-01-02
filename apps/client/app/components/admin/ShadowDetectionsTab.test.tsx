import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ShadowDetectionSummaryRow } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import type {
  CampaignGroupRow,
  ConfirmedStillActiveResponse,
  ShadowDetectionListResponse,
  ShadowDetectionRow,
} from '@client/app/hooks/data/shadowDetections';

// The data hooks are mocked so each path is driven directly.
const m = vi.hoisted(() => ({
  useShadowDetections: vi.fn(),
  mutateAsync: vi.fn(),
  bulkMutateAsync: vi.fn(),
  search: {} as Record<string, unknown>,
  navigate: vi.fn(),
  verdictError: null as Error | null,
  currentUser: { isAdmin: true } as { isAdmin: boolean; adminPermissions?: string[] },
  realWatch: false,
  advisory: { data: undefined } as { data?: { advisories: Record<string, unknown>[] } },
  assessments: [] as Record<string, unknown>[],
  bulkPending: false,
  bulkDetectionGrade: undefined as { graded: number; notGraded: number; failed?: boolean } | undefined,
  bulkDialogProps: vi.fn(),
  stillActive: { data: undefined, isError: false } as { data?: ConfirmedStillActiveResponse; isError: boolean },
  refetchStillActive: vi.fn(),
  keepActive: vi.fn(),
}));
vi.mock('@client/app/hooks/data/aiAdvisory', () => ({ useAiAdvisory: () => m.advisory }));
vi.mock('@client/app/hooks/data/shadowDetections', () => ({
  useShadowDetections: m.useShadowDetections,
  useShadowDetectionVerdict: () => ({ mutateAsync: m.mutateAsync, isPending: false, error: m.verdictError }),
  useShadowDetectionBulkVerdict: () => ({ mutateAsync: m.bulkMutateAsync, isPending: false, error: null }),
  useConfirmedStillActive: () => ({ ...m.stillActive, refetch: m.refetchStillActive }),
  useKeepDetectionAccountActive: () => ({ mutate: m.keepActive, mutateAsync: m.keepActive, isPending: false }),
  useAbuseAssessments: () => ({ data: m.assessments, isPending: false, error: null }),
  useRequestAbuseAssessment: () => ({ mutateAsync: vi.fn(), isPending: false, error: null }),
  useVerdictEval: () => ({ data: undefined, isPending: true, error: null, refetch: vi.fn() }),
}));
vi.mock('./VerdictEvalSetsPanel', () => ({ VerdictEvalSetsPanel: () => null }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: m.currentUser }) }));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => undefined,
  useSearch: () => m.search,
  useNavigate: () => m.navigate,
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params: Record<string, string>;
    children: React.ReactNode;
  }) => (
    <a href={to.replace('$userId', params.userId)} {...rest}>
      {children}
    </a>
  ),
}));

import ShadowDetectionsTab, {
  formatAccountFacts,
  formatPaymentAmount,
  campaignCascade,
  nestUnderCampaigns,
  relatedUnreviewed,
} from './ShadowDetectionsTab';
import { ADMIN_USERS_BULK_MAX } from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import { stillActiveSuspendPlan } from './ConfirmedStillActive';
import { caseBriefReason } from './DetectionCaseBrief';
vi.mock('./CampaignWatches/CampaignWatchesPanel', () => ({
  CampaignWatchesPanel: () => <div data-testid="campaign-watches-panel" />,
}));
vi.mock('./CampaignWatches/WatchAccountsButton', async importOriginal => {
  const actual = await importOriginal<typeof import('./CampaignWatches/WatchAccountsButton')>();
  return {
    WatchAccountsButton: (props: React.ComponentProps<typeof actual.WatchAccountsButton>) =>
      m.realWatch ? (
        <actual.WatchAccountsButton {...props} />
      ) : (
        <button
          data-testid="watch-accounts-stub"
          data-label={props.label}
          data-incomplete={String(props.incomplete)}
          data-hint={props.incompleteHint}
          disabled={props.incomplete}
        >
          Watch cohort
        </button>
      ),
  };
});
vi.mock('@client/app/hooks/data/campaignWatches', () => ({
  canUseCampaignWatches: (user: { isAdmin?: boolean } | null | undefined) => user?.isAdmin === true,
  useCreateCampaignWatch: () => ({ mutateAsync: vi.fn(), isPending: false }),
  watchErrorMessage: () => 'Could not create watch',
}));
import { DETECTIONS_INTRO_DISMISSED_KEY } from './DetectionsGuide';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderTab = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ShadowDetectionsTab />
    </CssVarsProvider>
  );

/** The statistics are on their own view. */
const renderAccuracy = () => {
  m.search = { ...m.search, detectionView: 'accuracy' };
  return renderTab();
};

const DETECTION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';

const detection = (over: Partial<ShadowDetectionRow> = {}): ShadowDetectionRow => ({
  id: DETECTION_ID,
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: '3 signups from one IP in 180 minutes',
  userIds: ['bbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccc'],
  network: { ip: '203.0.113.7', asn: 64500, asnOrg: 'Example Hosting', country: 'NL', hosting: true },
  signals: [{ key: 'signups', label: 'Signups from one IP', observed: 3, threshold: 3 }],
  windowMinutes: 180,
  group: null,
  payment: null,
  detectedAt: '2026-10-30T10:00:00.000Z',
  verdict: null,
  verdicts: [],
  revision: 4,
  ...over,
});

const summaryRow = (over: Partial<ShadowDetectionSummaryRow> = {}): ShadowDetectionSummaryRow => ({
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  recorded: 20,
  unreviewed: 5,
  noAction: 0,
  confirmedAbuse: 9,
  legitimateHuman: 2,
  legitimateAutomation: 1,
  insufficientEvidence: 3,
  automated: 0,
  ...over,
});

const list = (over: Partial<ShadowDetectionListResponse> = {}): ShadowDetectionListResponse => ({
  data: [detection()],
  truncated: false,
  summary: [summaryRow()],
  accounts: [],
  burstPeers: [],
  reviewers: [],
  caseAccounts: [],
  accountActivity: [],
  accountPaid: [],
  nonApiUsage: [],
  spendingNow: [],
  briefs: [],
  ...over,
});

/** Opens every case and shows all their detections. */
const showCaseDetections = () => {
  const click = (testId: RegExp) => screen.queryAllByTestId(testId).forEach(button => fireEvent.click(button));
  click(/^detection-case-.*-toggle-btn$/);
  click(/^detection-case-.*-detections-show-more-btn$/);
};

const queryResult = (data: ShadowDetectionListResponse) => ({
  data,
  isPending: false,
  error: null,
  refetch: vi.fn(),
});

// Covered by InterventionHolds.test.tsx; its own queries would shift this file's api mocks.
vi.mock('./InterventionHolds', () => ({ InterventionDecisionsPanel: () => null, InterventionHoldsCard: () => null }));
// The bulk dialog has its own tests; this stand-in confirms with the seeded reason and the server's
// detection-grade report, and records the detections it was handed.
vi.mock('./Users/List/UsersBulkActionDialog', () => ({
  UsersBulkActionDialog: ({
    type,
    onDone,
    onClose,
    initialReason,
    initialSetCreditsToZero,
    detectionGrade,
    target,
  }: {
    type: string;
    onDone: (outcome: { reason: string; pending: boolean; detectionGrade?: unknown }) => void;
    onClose: () => void;
    initialReason?: { note: string };
    initialSetCreditsToZero?: boolean;
    detectionGrade?: unknown;
    target?: unknown;
  }) => (
    <button
      data-testid={`bulk-dialog-stub-${type}`}
      onClick={() => {
        m.bulkDialogProps({ type, detectionGrade, initialReason, initialSetCreditsToZero, target });
        onDone(
          m.bulkPending
            ? { reason: initialReason?.note ?? '', pending: true }
            : { reason: initialReason?.note ?? '', pending: false, detectionGrade: m.bulkDetectionGrade }
        );
        onClose();
      }}
    />
  ),
}));

/** Opens the details of every listed detection. */
const openDetails = () => {
  for (const button of screen.getAllByTestId(/^shadow-detection-details-btn-/)) {
    if (button.getAttribute('aria-expanded') === 'false') fireEvent.click(button);
  }
};

describe('ShadowDetectionsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.bulkPending = false;
    m.bulkDetectionGrade = undefined;
    window.localStorage.clear();
    m.search = {};
    m.verdictError = null;
    m.currentUser = { isAdmin: true };
    m.realWatch = false;
    m.advisory = { data: undefined };
    m.assessments = [];
    m.stillActive = { data: undefined, isError: false };
    m.useShadowDetections.mockReturnValue(queryResult(list()));
  });

  // The URL patch the last navigate wrote, applied to an empty search.
  const lastSearchPatch = (): Record<string, unknown> => {
    const { search } = m.navigate.mock.lastCall?.[0] as { search: (previous: object) => Record<string, unknown> };
    return search({});
  };

  describe('accounts still active in confirmed cases', () => {
    const [FIRST, SECOND] = ['bbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccc'];
    const TRANSITIVE = 'eeeeeeeeeeeeeeeeeeeeeeee';
    const stillActive = (over: Partial<ConfirmedStillActiveResponse> = {}) => {
      m.stillActive = {
        isError: false,
        data: {
          userIds: [FIRST, SECOND],
          cases: [{ detectionId: DETECTION_ID, detector: 'signupNetworkBurst', userIds: [FIRST, SECOND] }],
          kept: [],
          ...over,
        },
      };
    };
    const showConfirmed = (over: Partial<ShadowDetectionRow> = {}) =>
      m.useShadowDetections.mockReturnValue(
        queryResult(list({ data: [detection({ verdict: 'confirmed_abuse', ...over })] }))
      );
    const alert = () => screen.queryByTestId('shadow-detection-still-active-alert');

    it('shows nothing while the count is unknown or zero', () => {
      const { unmount } = renderTab();
      expect(alert()).toBeNull();
      unmount();
      stillActive({ userIds: [], cases: [] });
      renderTab();
      expect(alert()).toBeNull();
    });

    it('announces the count and opens the bulk suspend for those accounts, grading nothing', () => {
      stillActive();
      renderTab();
      expect(alert()).toHaveAttribute('role', 'status');
      expect(alert()).toHaveTextContent('2 accounts in confirmed abuse cases are still active');
      expect(alert()).toHaveTextContent('Recording a verdict does not suspend them.');

      fireEvent.click(screen.getByTestId('shadow-detection-still-active-review-btn'));
      expect(m.bulkDialogProps).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));

      expect(m.bulkDialogProps).toHaveBeenCalledWith({
        type: 'suspend',
        target: { kind: 'ids', userIds: [FIRST, SECOND] },
        initialReason: { preset: null, note: 'Multiple accounts to obtain free credits' },
        initialSetCreditsToZero: true,
        detectionGrade: undefined,
      });
      expect(m.refetchStillActive).toHaveBeenCalled();
    });

    it('passes at most one bulk batch of accounts', () => {
      const userIds = Array.from({ length: ADMIN_USERS_BULK_MAX + 3 }, (_, index) => `user-${index}`);
      expect(stillActiveSuspendPlan({ userIds, cases: [], kept: [] }).userIds).toHaveLength(ADMIN_USERS_BULK_MAX);
    });

    it('shows the count without the button to an admin who cannot suspend', () => {
      m.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
      stillActive();
      renderTab();
      expect(alert()).toBeInTheDocument();
      expect(screen.queryByTestId('shadow-detection-still-active-review-btn')).toBeNull();
    });

    it('says when the check failed and retries it', () => {
      m.stillActive = { isError: true };
      renderTab();
      expect(screen.getByTestId('shadow-detection-still-active-error')).toHaveTextContent(
        'Could not check for accounts still active. Retry'
      );
      fireEvent.click(screen.getByTestId('shadow-detection-still-active-retry-btn'));
      expect(m.refetchStillActive).toHaveBeenCalled();
    });

    it('marks a confirmed row with how many of its accounts are active', () => {
      showConfirmed();
      stillActive({ cases: [{ detectionId: DETECTION_ID, detector: 'signupNetworkBurst', userIds: [FIRST] }] });
      renderTab();
      expect(screen.getByTestId(`shadow-detection-still-active-${DETECTION_ID}`)).toHaveTextContent('1 still active');
    });

    it('keeps an account active with a reason, without recording a verdict', async () => {
      m.keepActive.mockResolvedValue({ changed: true });
      showConfirmed();
      stillActive();
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      fireEvent.click(await screen.findByTestId(`shadow-detection-keep-active-btn-${FIRST}`));
      const reason = await screen.findByTestId('shadow-detection-keep-active-dialog-reason-input');
      expect(reason).toHaveAttribute('placeholder', 'Why is this account fine? Recorded in the audit log.');
      fireEvent.change(reason, { target: { value: 'Known partner account' } });
      fireEvent.click(screen.getByTestId('shadow-detection-keep-active-dialog-confirm-btn'));

      await waitFor(() =>
        expect(m.keepActive).toHaveBeenCalledWith({ action: 'keep', userId: FIRST, reason: 'Known partner account' })
      );
      await waitFor(() => expect(screen.queryByTestId('shadow-detection-keep-active-dialog')).toBeNull());
      expect(screen.getByTestId('shadow-detection-verdict-dialog')).toBeInTheDocument();
      expect(m.mutateAsync).not.toHaveBeenCalled();
    });

    it('names who kept an account active and undoes it', async () => {
      showConfirmed();
      stillActive({
        userIds: [SECOND],
        cases: [{ detectionId: DETECTION_ID, detector: 'signupNetworkBurst', userIds: [SECOND] }],
        kept: [{ userId: FIRST, keptByName: 'Sample Admin', keptAt: '2026-12-01T00:00:00.000Z' }],
      });
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      expect(await screen.findByTestId(`shadow-detection-kept-active-${FIRST}`)).toHaveTextContent(
        'Kept active by Sample Admin Undo'
      );
      fireEvent.click(screen.getByTestId(`shadow-detection-keep-active-undo-btn-${FIRST}`));
      expect(m.keepActive).toHaveBeenCalledWith({ action: 'undo', userId: FIRST }, expect.anything());
      expect(m.mutateAsync).not.toHaveBeenCalled();
    });

    it('offers no control on a transitive campaign member or on an unconfirmed detection', async () => {
      const member = (userId: string, membership: 'direct' | 'transitive') => ({
        userId,
        membership,
        linkCount: 1,
        signedUpAt: '2026-10-30T00:00:00.000Z',
      });
      const group: CampaignGroupRow = {
        policyVersion: 1,
        window: { from: '2026-10-28T00:00:00.000Z', to: '2026-10-30T00:00:00.000Z' },
        firstObservedAt: '2026-10-30T00:00:00.000Z',
        lastObservedAt: '2026-10-30T00:00:00.000Z',
        members: [member(FIRST, 'direct'), member(TRANSITIVE, 'transitive')],
        links: [],
        evidence: [],
        ignored: [],
        unknown: { fingerprint: 0, network: 0 },
        truncated: false,
        totals: { direct: 1, transitive: 1, links: 1 },
      };
      showConfirmed({ detector: 'accountCampaign', userIds: [FIRST, TRANSITIVE], group });
      // The transitive id is listed on purpose: the dialog must not offer it even then.
      stillActive({
        cases: [{ detectionId: DETECTION_ID, detector: 'accountCampaign', userIds: [FIRST, TRANSITIVE] }],
      });
      const { unmount } = renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      expect(await screen.findByTestId(`shadow-detection-keep-active-btn-${FIRST}`)).toBeInTheDocument();
      expect(screen.queryByTestId(`shadow-detection-keep-active-btn-${TRANSITIVE}`)).toBeNull();
      unmount();

      showConfirmed({ verdict: null });
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      await screen.findByTestId('shadow-detection-verdict-dialog');
      expect(screen.queryByTestId(`shadow-detection-keep-active-btn-${FIRST}`)).toBeNull();
    });
  });

  describe('AI advisory suggestion', () => {
    const advise = (detectionId = DETECTION_ID, assessmentId: string | null = 'assessment-1') => {
      m.advisory = {
        data: {
          advisories: [
            {
              userId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
              detectionId,
              ...(assessmentId ? { assessmentId } : {}),
              detector: 'signupNetworkBurst',
              abuseProbability: 0.9,
              assessedAt: '2026-10-30T11:00:00.000Z',
            },
          ],
        },
      };
    };
    const row = () => screen.getByTestId(`shadow-detection-row-${DETECTION_ID}`);

    it('shows a neutral chip on an unreviewed row the advisory flags', () => {
      advise();
      renderTab();
      expect(screen.getByTestId(`shadow-detection-ai-${DETECTION_ID}-chip`)).toHaveTextContent(
        '\u2726 Confirmed abuse, High'
      );
    });

    it('opens the dialog prefilled with the proposed verdict and reason on A', async () => {
      advise();
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      renderTab();
      fireEvent.keyDown(row(), { key: 'a' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      expect(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).toBeChecked();
      expect(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input')).toHaveValue(
        'Accepted AI suggestion'
      );
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ verdict: 'confirmed_abuse', reason: 'Accepted AI suggestion' })
        )
      );
    });

    it('opens the dialog with nothing preselected on O', async () => {
      advise();
      renderTab();
      fireEvent.keyDown(row(), { key: 'o' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      expect(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).not.toBeChecked();
      expect(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input')).toHaveValue('');
    });

    const assessed = () => {
      m.assessments = [
        {
          id: 'assessment-1',
          detectionId: DETECTION_ID,
          result: 'abuse',
          probabilities: [{ value: 'abuse', probability: 0.9 }],
          confidence: 0.9,
          model: 'example-model',
          modelVersion: null,
          policyVersion: 1,
          evidenceVersion: 1,
          featureSummary: {},
          failure: null,
          trigger: 'sweep',
          assessedAt: '2026-10-30T11:00:00.000Z',
        },
      ];
    };

    it('fills the verdict and the reason when the dialog suggestion is accepted', async () => {
      assessed();
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      const reason = within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input');
      expect(reason).toHaveValue('');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-assessment-suggestion-accept-btn'));
      const currentDialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      expect(within(currentDialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).toBeChecked();
      expect(within(currentDialog).getByTestId('shadow-detection-verdict-dialog-reason-input')).toHaveValue(
        'Accepted AI suggestion'
      );
      fireEvent.click(within(currentDialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ verdict: 'confirmed_abuse', reason: 'Accepted AI suggestion' })
        )
      );
    });

    const confirmGrade = async (dialog: HTMLElement) => {
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
    };

    it('names the assessment when the dialog suggestion is accepted', async () => {
      assessed();
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-assessment-suggestion-accept-btn'));
      // Accepting remounts the dialog form, so the node found before it is detached.
      const currentDialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      expect(within(currentDialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).toBeChecked();
      expect(within(currentDialog).getByTestId('shadow-detection-verdict-dialog-reason-input')).toHaveValue(
        'Accepted AI suggestion'
      );
      const confirm = within(currentDialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn');
      expect(confirm).toBeInTheDocument();
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);
      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ verdict: 'confirmed_abuse', aiDecision: { assessmentId: 'assessment-1' } })
        )
      );
    });

    it('sends the why-wrong pick as the override reason', async () => {
      assessed();
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'legitimate_automation' }) });
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-assessment-suggestion-override-btn'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-assessment-suggestion-why-1'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-assessment-suggestion-override-continue-btn'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_automation'));
      await confirmGrade(dialog);
      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            verdict: 'legitimate_automation',
            aiDecision: { assessmentId: 'assessment-1', overrideReason: 'Missing context' },
          })
        )
      );
    });

    it('names the assessment for a row-shortcut accept', async () => {
      advise();
      assessed();
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      renderTab();
      fireEvent.keyDown(row(), { key: 'a' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ aiDecision: { assessmentId: 'assessment-1' } })
        )
      );
    });

    it('names the advisory assessment for a row-shortcut accept before the assessments load', async () => {
      advise();
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      renderTab();
      fireEvent.keyDown(row(), { key: 'a' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ aiDecision: { assessmentId: 'assessment-1' } })
        )
      );
    });

    it('opens the plain dialog, without an AI accept, when the advisory has no assessment id', async () => {
      advise(DETECTION_ID, null);
      renderTab();
      fireEvent.keyDown(row(), { key: 'a' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
      expect(m.mutateAsync).not.toHaveBeenCalled();
    });

    it('sends no aiDecision when there is no assessment', async () => {
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      await confirmGrade(dialog);
      await waitFor(() => expect(m.mutateAsync).toHaveBeenCalledTimes(1));
      expect(m.mutateAsync.mock.calls[0][0]).not.toHaveProperty('aiDecision');
    });

    it('sends no aiDecision when the admin grades without using the assessment', async () => {
      assessed();
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      await confirmGrade(dialog);
      await waitFor(() => expect(m.mutateAsync).toHaveBeenCalledTimes(1));
      expect(m.mutateAsync.mock.calls[0][0]).not.toHaveProperty('aiDecision');
    });

    it('opens the why-wrong picker in the dialog on O', async () => {
      advise();
      assessed();
      renderTab();
      fireEvent.keyDown(row(), { key: 'o' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      expect(within(dialog).getByTestId('shadow-detection-assessment-suggestion-why-0')).toBeTruthy();
      expect(within(dialog).queryByTestId('shadow-detection-assessment-suggestion-override-btn')).toBeNull();
    });

    it('shows no chip and leaves A inert when the advisory is unavailable', () => {
      renderTab();
      expect(screen.queryByTestId(`shadow-detection-ai-${DETECTION_ID}`)).toBeNull();
      fireEvent.keyDown(row(), { key: 'a' });
      expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull();
    });

    it('shows no chip on a reviewed row', () => {
      advise();
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [detection({ verdict: 'confirmed_abuse' })] })));
      renderTab();
      expect(screen.queryByTestId(`shadow-detection-ai-${DETECTION_ID}`)).toBeNull();
    });

    it('keeps A inert for a support reader', () => {
      advise();
      m.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
      renderTab();
      expect(screen.getByTestId(`shadow-detection-ai-${DETECTION_ID}-chip`)).toBeTruthy();
      fireEvent.keyDown(row(), { key: 'a' });
      expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull();
    });
  });

  it('leaves the outer padding to the admin page frame', () => {
    renderTab();
    const root = screen.getByTestId('admin-shadow-detections-tab');
    const style = getComputedStyle(root);
    for (const side of [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft]) {
      expect(parseFloat(side || '0')).toBe(0);
    }
  });

  it('explains synchronized starts, stopped calls and cohort funding before an AI assessment', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              detector: 'completionSynchrony',
              wouldAction: 'none',
              userIds: ['a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24)],
              completionSynchrony: {
                source: 'api_key_request_starts',
                windowHours: 24,
                eventsScanned: 9,
                legacyRows: 2,
                scanTruncated: false,
                bursts: 3,
                synchronizedModelSwitches: 1,
                distinctRequestedModels: 2,
                maxStartSkewMilliseconds: 400,
                completedRequests: 5,
                dailyCapRejectedRequests: 2,
                otherRejectedRequests: 1,
                interruptedOrUnknownRequests: 1,
                scannedAt: '2026-01-01T12:00:00Z',
                firstObservedAt: '2026-01-01T11:50:00Z',
                lastObservedAt: '2026-01-01T11:59:00Z',
                creditExposure: {
                  scope: 'cohort_completion_api_24h',
                  creditsCharged: 15,
                  grantFundedCredits: 10,
                  unknownFundingCredits: 5,
                  scanTruncated: false,
                },
              },
            }),
          ],
        })
      )
    );
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const evidence = screen.getByTestId('completion-synchrony-observation');
    expect(evidence).toHaveTextContent('3 repeated request-start bursts');
    expect(evidence).toHaveTextContent('2 stopped by daily free-tier caps');
    expect(evidence).toHaveTextContent('1 other rejected or failed');
    expect(evidence).toHaveTextContent('10 grant-funded');
    expect(evidence).toHaveTextContent('not proof of one operator');
    expect(evidence).toHaveTextContent('Coverage is incomplete');
    expect(m.mutateAsync).not.toHaveBeenCalled();
  });

  it('explains a capped sequence before AI assessment and keeps exact-account watches available', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              detector: 'completionSequence',
              wouldAction: 'none',
              completionSequence: {
                source: 'completion_usage_ledger',
                windowHours: 24,
                eventsScanned: 5000,
                scanTruncated: true,
                rounds: 2,
                minRequestsPerRound: 3,
                maxRequestsPerRound: 3,
                maxRoundSpanSeconds: 10,
                minGapSeconds: 60,
                maxGapSeconds: 60,
                firstObservedAt: '2026-01-01T12:00:00Z',
                lastObservedAt: '2026-01-01T12:02:00Z',
              },
            }),
          ],
        })
      )
    );
    renderTab();
    expect(screen.getByRole('button', { name: 'Watch cohort' })).toBeEnabled();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    expect(screen.getByTestId('completion-sequence-observation')).toHaveTextContent('review-only');
    expect(screen.getByTestId('completion-sequence-observation')).toHaveTextContent('coverage is incomplete');
    expect(
      screen.getAllByRole('button', { name: 'Watch cohort' }).every(button => !button.hasAttribute('disabled'))
    ).toBe(true);
  });

  it('defaults to unreviewed detections and renders the rows', () => {
    renderTab();

    expect(m.useShadowDetections).toHaveBeenCalledWith({ detector: undefined, verdict: 'unreviewed' });
    const row = screen.getByTestId(`shadow-detection-row-${DETECTION_ID}`);
    expect(within(row).getByText('3 signups from one IP in 180 minutes')).toBeTruthy();
    expect(within(row).getByText('Not reviewed')).toBeTruthy();
    expect(screen.queryByTestId(`shadow-detection-details-${DETECTION_ID}`)).toBeNull();

    openDetails();
    const details = within(screen.getByTestId(`shadow-detection-details-${DETECTION_ID}`));
    expect(details.getByText('Suggested response')).toBeTruthy();
    expect(details.getByText('Contain')).toBeTruthy();
    expect(details.getByText('Signup network burst, rules version 1')).toBeTruthy();
    expect(details.getByText('203.0.113.7 / Example Hosting / NL / Hosting')).toBeTruthy();
    expect(
      screen.getByTestId(`shadow-detection-user-link-${DETECTION_ID}-bbbbbbbbbbbbbbbbbbbbbbbb`).getAttribute('href')
    ).toBe('/admin/users/bbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('shows each detector and its precision on the accuracy view', () => {
    renderAccuracy();

    const strip = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1');
    // 9 confirmed of 12 conclusive; insufficient evidence is left out.
    expect(screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-precision').textContent).toBe('75%');
    expect(within(strip).getByText('of 12 clear verdicts')).toBeTruthy();
    expect(within(strip).getByText('15')).toBeTruthy();
    expect(within(strip).getByText('2 human, 1 automation')).toBeTruthy();
    fireEvent.click(screen.getByTestId('shadow-detection-precision-note'));
    const note = screen.getByRole('tooltip').textContent;
    expect(note).toContain(
      'Automation grades a stale signup burst or fast-key farming detection as insufficient evidence unless the named account was suspended, reinstated or flagged by another detector, or the latest AI advisory says abuse, or says legitimate automation when that account has spent credits. A fast-key farming detection also stays ungraded while a link to other accounts, its spend or sustained API-only use still backs it.'
    );
    expect(note).not.toContain('corroborated');
  });

  it('labels the accuracy columns in order', () => {
    renderAccuracy();
    const table = screen.getByRole('table', { name: 'Detector accuracy' });
    const headers = within(table).getAllByRole('columnheader');
    const labels = [
      'Detector',
      'Flagged',
      'Reviewed',
      'Closed automatically',
      'Right when it flags',
      'Wrong flags',
      'Ready for temporary limits?',
      'Ready for automatic suspension?',
    ];
    expect(headers).toHaveLength(labels.length);
    labels.forEach((label, index) => expect(headers[index]).toHaveTextContent(label));
  });

  it('names the rules version in the row details', () => {
    renderTab();
    showCaseDetections();
    fireEvent.click(screen.getByTestId(`shadow-detection-details-btn-${DETECTION_ID}`));
    expect(screen.getByTestId(`shadow-detection-details-${DETECTION_ID}`)).toHaveTextContent('rules version 1');
  });

  it('gives each detector its own row and older-versions toggle', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          summary: [
            summaryRow({ detector: 'paymentRisk', policyVersion: 1 }),
            summaryRow({ detector: 'fastKeyFarming', policyVersion: 1 }),
            summaryRow({ detector: 'paymentRisk', policyVersion: 2 }),
            summaryRow({ detector: 'fastKeyFarming', policyVersion: 2 }),
          ],
        })
      )
    );
    renderAccuracy();
    const row = (id: string) => screen.queryByTestId(`shadow-detection-summary-${id}`);
    expect(row('paymentRisk-v2')).toBeTruthy();
    expect(row('fastKeyFarming-v2')).toBeTruthy();
    expect(row('paymentRisk-v1')).toBeNull();

    fireEvent.click(screen.getByTestId('shadow-detection-older-versions-paymentRisk'));
    expect(row('paymentRisk-v1')).toBeTruthy();
    expect(row('fastKeyFarming-v1')).toBeNull();
  });

  it('shows a failed first load on the accuracy view with a retry', () => {
    const query = { ...queryResult(list()), data: undefined, isError: true, error: new Error('boom') };
    m.useShadowDetections.mockReturnValue(query);
    renderAccuracy();
    expect(screen.getByText("Couldn't load detector accuracy.")).toBeTruthy();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(query.refetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the loaded figures when a refetch fails', () => {
    m.useShadowDetections.mockReturnValue({ ...queryResult(list()), isError: true, error: new Error('boom') });
    renderAccuracy();
    expect(screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1')).toBeTruthy();
    expect(screen.queryByText("Couldn't load detector accuracy.")).toBeNull();
  });

  it('shows the skeleton, not the empty state, until the figures load', () => {
    m.useShadowDetections.mockReturnValue({ ...queryResult(list()), data: undefined, isPending: true });
    renderAccuracy();
    expect(screen.getAllByTestId('admin-table-skeleton-row').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('admin-empty-state')).toBeNull();
  });

  it('clears the detector filter from an empty accuracy view', async () => {
    m.search = { detectionDetector: 'paymentRisk', detectionVerdict: 'confirmed_abuse' };
    renderAccuracy();
    expect(screen.getByText('No detections recorded for this detector')).toBeTruthy();
    fireEvent.click(screen.getByTestId('shadow-detection-accuracy-reset-btn'));
    await waitFor(() => expect(m.navigate).toHaveBeenCalled());
    // Applied to the current search, so a handler that clears nothing or too much fails.
    const next = m.navigate.mock.lastCall![0].search(m.search);
    expect(next.detectionDetector).toBeUndefined();
    expect(next.detectionVerdict).toBe('confirmed_abuse');
    expect(next.detectionView).toBe('accuracy');
  });

  it('shows the error when a refresh of an empty list fails', () => {
    const query = { ...queryResult(list({ data: [], summary: [] })), isError: true, error: new Error('boom') };
    m.useShadowDetections.mockReturnValue(query);
    renderAccuracy();
    expect(screen.getByText("Couldn't load detector accuracy.")).toBeTruthy();
    expect(screen.queryByText('No detections recorded yet')).toBeNull();
  });

  it('refreshes from an empty accuracy view with no filter', () => {
    const query = queryResult(list({ data: [], summary: [] }));
    m.useShadowDetections.mockReturnValue(query);
    renderAccuracy();
    expect(screen.getByText('No detections recorded yet')).toBeTruthy();
    fireEvent.click(screen.getByTestId('shadow-detection-accuracy-reset-btn'));
    expect(query.refetch).toHaveBeenCalledTimes(1);
  });

  it('folds older rules versions under the newest, each with its own precision', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          summary: [
            summaryRow({
              detector: 'fastKeyFarming',
              policyVersion: 2,
              confirmedAbuse: 4,
              legitimateHuman: 1,
              legitimateAutomation: 0,
            }),
            summaryRow({
              detector: 'fastKeyFarming',
              policyVersion: 1,
              confirmedAbuse: 1,
              legitimateHuman: 1,
              legitimateAutomation: 0,
            }),
          ],
        })
      )
    );
    renderAccuracy();
    expect(screen.getByTestId('shadow-detection-summary-fastKeyFarming-v2')).toHaveTextContent('80%');
    expect(screen.queryByTestId('shadow-detection-summary-fastKeyFarming-v1')).toBeNull();

    const toggle = screen.getByTestId('shadow-detection-older-versions-fastKeyFarming');
    expect(toggle).toHaveTextContent('Show older versions (1)');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByTestId('shadow-detection-summary-fastKeyFarming-v1')).toHaveTextContent('50%');
    expect(screen.getByTestId('shadow-detection-older-versions-fastKeyFarming')).toHaveAttribute(
      'aria-expanded',
      'true'
    );

    fireEvent.click(screen.getByTestId('shadow-detection-older-versions-fastKeyFarming'));
    expect(screen.queryByTestId('shadow-detection-summary-fastKeyFarming-v1')).toBeNull();
  });

  describe('current usage outside the API', () => {
    const USER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const TEXT_ID = `shadow-detection-non-api-usage-${DETECTION_ID}`;
    const fastKey = detection({
      detector: 'fastKeyFarming',
      policyVersion: 2,
      userIds: [USER],
      signals: [{ key: 'nonApiUsageEvents', label: 'Usage events outside the API', observed: 0, threshold: 0 }],
    });
    const show = (nonApiUsage: ShadowDetectionListResponse['nonApiUsage'], row = fastKey) => {
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [row], nonApiUsage })));
      renderTab();
      openDetails();
    };

    it('shows the current count and latest time beside the recorded count, in the row and the dialog', async () => {
      show([{ userId: USER, events: 12, lastAt: '2026-12-15T11:56:00.000Z' }]);
      expect(screen.getByTestId(TEXT_ID)).toHaveTextContent(
        /^Usage outside the API now: 12 \(0 when detected\), latest .*2026/
      );
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      expect(await screen.findByTestId(`shadow-detection-dialog-non-api-usage-${DETECTION_ID}`)).toHaveTextContent(
        'Usage outside the API now: 12 (0 when detected)'
      );
    });

    it('tells zero from a count that could not be read', () => {
      show([{ userId: USER, events: 0, lastAt: null }]);
      expect(screen.getByTestId(TEXT_ID)).toHaveTextContent(/^Usage outside the API now: 0 \(0 when detected\)$/);
    });

    it('says when the count could not be read', () => {
      show([]);
      expect(screen.getByTestId(TEXT_ID)).toHaveTextContent('Usage outside the API now: could not be read');
    });

    it('is not shown for other detectors', () => {
      show([], detection());
      expect(screen.queryByTestId(TEXT_ID)).toBeNull();
    });
  });

  it('lists would-not-act records without counting them as unreviewed', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({ summary: [summaryRow({ recorded: 26, noAction: 6 })], data: [detection({ wouldAction: 'none' })] })
      )
    );
    const { unmount } = renderTab();
    openDetails();
    expect(within(screen.getByTestId(`shadow-detection-details-${DETECTION_ID}`)).getByText('None')).toBeTruthy();
    unmount();

    renderAccuracy();
    const strip = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1');
    expect(within(strip).getByText('6 logged only')).toBeTruthy();
    // 26 recorded - 6 no-action - 15 graded.
    expect(within(strip).getByText('5 waiting')).toBeTruthy();
    expect(screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-precision').textContent).toBe('75%');
  });

  it('reads the verdict and detector filters from the URL', () => {
    m.search = { detectionVerdict: 'all', detectionDetector: 'signupNetworkBurst' };
    renderTab();
    expect(m.useShadowDetections).toHaveBeenCalledWith({ detector: 'signupNetworkBurst', verdict: undefined });
  });

  it('shows an empty precision when no verdict is conclusive', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          summary: [summaryRow({ confirmedAbuse: 0, legitimateHuman: 0, legitimateAutomation: 0 })],
        })
      )
    );
    renderAccuracy();
    expect(screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-precision').textContent).toBe('\u2014');
    expect(screen.getByText('No clear verdicts yet')).toBeTruthy();
  });

  it('opens a version 1 signup burst row under version 3', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              policyVersion: 3,
              signals: [
                { key: 'ipSignups', label: 'Self-serve signups from this IP', observed: 2, threshold: 1 },
                { key: 'sharedEgress', label: 'Shared-egress network (carrier)', observed: 1, threshold: null },
              ],
            }),
          ],
          summary: [summaryRow(), summaryRow({ policyVersion: 3, recorded: 1 })],
        })
      )
    );
    renderAccuracy();
    expect(screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v3')).toHaveTextContent('Rules version 3');
    fireEvent.click(screen.getByTestId('shadow-detection-older-versions-signupNetworkBurst'));
    expect(screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1')).toHaveTextContent('Rules version 1');
  });

  it('names the corroborating signal on v3 signup burst rows and leaves v2 rows unchanged', () => {
    const BLOCKED_ID = 'dddddddddddddddddddddddd';
    const LOCKSTEP_ID = 'eeeeeeeeeeeeeeeeeeeeeeee';
    const V2_ID = 'ffffffffffffffffffffffff';
    const ipSignups = { key: 'ipSignups', label: 'Self-serve signups from this IP', observed: 2, threshold: 1 };
    const carrier = { key: 'sharedEgress', label: 'Shared-egress network (carrier)', observed: 1, threshold: null };
    const corroboration = (key: string) => ({ key, label: `${key} (1 yes)`, observed: 1, threshold: null });
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              id: BLOCKED_ID,
              policyVersion: 3,
              signals: [ipSignups, corroboration('siblingBlocked'), carrier],
            }),
            detection({
              id: LOCKSTEP_ID,
              policyVersion: 3,
              signals: [ipSignups, corroboration('siblingLockstep'), carrier],
            }),
            detection({ id: V2_ID, policyVersion: 2, signals: [ipSignups, corroboration('sharedJa4')] }),
          ],
        })
      )
    );
    renderTab();
    showCaseDetections();
    openDetails();
    expect(screen.getByTestId(`shadow-detection-corroboration-${BLOCKED_ID}`).textContent).toBe(
      'Corroborated by: an earlier signup on this IP is banned, suspended or dispute-locked'
    );
    expect(screen.getByTestId(`shadow-detection-corroboration-${LOCKSTEP_ID}`).textContent).toBe(
      'Corroborated by: signed up within minutes of an earlier signup on this IP'
    );
    expect(screen.queryByTestId(`shadow-detection-corroboration-${V2_ID}`)).toBeNull();
  });

  it('keeps the guide button named when a phone shows only its icon', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list()));
    renderTab();
    expect(screen.getByTestId('shadow-detection-guide-btn')).toHaveAttribute('aria-label', 'How this page works');
  });

  it('puts when a detection was last seen beside its detector for phones', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list()));
    renderTab();
    const phone = screen.getByTestId(`shadow-detection-details-btn-${DETECTION_ID}-last-seen`);
    const column = screen.getByTestId(`shadow-detection-row-${DETECTION_ID}`).querySelector('[data-phone-hidden] time');
    expect(phone.querySelector('time')?.dateTime).toBe(column?.getAttribute('datetime'));
  });

  describe('with nothing left to review', () => {
    const NAMED = 'b'.repeat(24);
    const emptyState = (stillActive: typeof m.stillActive) => {
      m.stillActive = stillActive;
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [], summary: [] })));
      renderTab();
    };
    const active = (userIds: string[]) => ({ data: { userIds, cases: [], kept: [] }, isError: false });

    it('says all is caught up when no confirmed account is still active, and links to past verdicts', async () => {
      emptyState(active([]));
      expect(screen.getByText('All caught up')).toBeTruthy();
      expect(
        screen.getByText('Every detection has a verdict, and no accounts are waiting to be suspended.')
      ).toBeTruthy();
      fireEvent.click(screen.getByTestId('shadow-detection-past-verdicts-btn'));
      await waitFor(() => expect(m.navigate).toHaveBeenCalled());
      expect(lastSearchPatch()).toMatchObject({ detectionVerdict: 'all' });
    });

    it.each([
      [[NAMED], 'Every detection has a verdict, but 1 confirmed account is still active. Suspend it above.'],
      [
        [NAMED, 'c'.repeat(24)],
        'Every detection has a verdict, but 2 confirmed accounts are still active. Suspend them above.',
      ],
    ])('points at the confirmed accounts still active (%#)', (userIds, text) => {
      emptyState(active(userIds));
      expect(screen.getByText('No cases left to review')).toBeTruthy();
      expect(screen.getByText(text)).toBeTruthy();
    });

    it('does not suggest suspending to an admin who cannot', () => {
      m.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
      emptyState(active([NAMED]));
      expect(screen.getByText('Every detection has a verdict, but 1 confirmed account is still active.')).toBeTruthy();
    });

    it('can be refreshed, along with the check for accounts still active', () => {
      m.refetchStillActive.mockClear();
      const query = queryResult(list({ data: [], summary: [] }));
      m.useShadowDetections.mockReturnValue(query);
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-refresh-btn'));
      expect(query.refetch).toHaveBeenCalledTimes(1);
      expect(m.refetchStillActive).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['has not loaded', { data: undefined, isError: false }],
      ['failed', { ...active([]), isError: true }],
    ])('claims nothing about active accounts when that check %s', (_state, stillActive) => {
      emptyState(stillActive);
      expect(screen.getByText('No cases left to review')).toBeTruthy();
      expect(screen.getByText('Every detection has a verdict.')).toBeTruthy();
    });
  });

  it('shows the truncated notice when the list was cut', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list({ truncated: true })));
    renderTab();
    expect(screen.getByTestId('shadow-detection-truncated')).toBeTruthy();
  });

  it('counts every waiting detection on the Review tab, whatever the filters or the list limit', () => {
    m.search = { detectionDetector: 'paymentRisk', detectionVerdict: 'confirmed_abuse' };
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          truncated: true,
          summary: [summaryRow({ unreviewed: 30 }), summaryRow({ detector: 'paymentRisk', unreviewed: 7 })],
        })
      )
    );
    renderTab();
    expect(screen.getByTestId('shadow-detection-views-review-count').textContent).toBe('37');
  });

  it('shows no waiting count until the list has loaded', () => {
    m.useShadowDetections.mockReturnValue({ ...queryResult(list()), data: undefined, isPending: true });
    renderTab();
    expect(screen.queryByTestId('shadow-detection-views-review-count')).toBeNull();
  });

  it('keeps the waiting count while a new filter loads', () => {
    const { rerender } = renderTab();
    m.search = { detectionVerdict: 'confirmed_abuse' };
    m.useShadowDetections.mockReturnValue({ ...queryResult(list()), data: undefined, isPending: true });
    rerender(
      <CssVarsProvider theme={appTheme}>
        <ShadowDetectionsTab />
      </CssVarsProvider>
    );
    expect(screen.getByTestId('shadow-detection-views-review-count').textContent).toBe('5');
  });

  describe('views', () => {
    const isOpen = (id: string) =>
      screen.getByTestId(`shadow-detection-views-${id}-btn`).getAttribute('aria-pressed') === 'true';

    it.each([undefined, 'nonsense'])('opens on the queue alone for detectionView=%s', detectionView => {
      m.search = { detectionView };
      renderTab();
      expect(isOpen('review')).toBe(true);
      expect(screen.getByTestId(`shadow-detection-row-${DETECTION_ID}`)).toBeTruthy();
      expect(screen.queryByTestId('shadow-detection-summary')).toBeNull();
      expect(screen.queryByTestId('campaign-watches-panel')).toBeNull();
    });

    it('opens the watched campaigns on their own', () => {
      m.search = { detectionView: 'watching' };
      renderTab();
      expect(isOpen('watching')).toBe(true);
      expect(screen.getByTestId('campaign-watches-panel')).toBeTruthy();
      expect(screen.queryByTestId(`shadow-detection-row-${DETECTION_ID}`)).toBeNull();
    });

    it('opens Watching for a link that only names a watch, so its dialog can show', () => {
      m.search = { campaignWatch: DETECTION_ID };
      renderTab();
      expect(isOpen('watching')).toBe(true);
      expect(screen.getByTestId('campaign-watches-panel')).toBeTruthy();
    });

    it('keeps an admin without watch access on Review, with no Watching tab', () => {
      m.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
      m.search = { detectionView: 'watching', campaignWatch: DETECTION_ID };
      renderTab();
      expect(screen.queryByTestId('shadow-detection-views-watching-btn')).toBeNull();
      expect(isOpen('review')).toBe(true);
    });

    it('writes the view to the URL and keeps the filters', () => {
      m.search = { detectionDetector: 'paymentRisk', detectionVerdict: 'confirmed_abuse' };
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-views-accuracy-btn'));
      const { search } = m.navigate.mock.calls.at(-1)![0];
      expect(search(m.search)).toMatchObject({ ...m.search, detectionView: 'accuracy' });
    });

    it('clears the view from the URL when Review is chosen', () => {
      m.search = { detectionView: 'accuracy' };
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-views-review-btn'));
      const { search } = m.navigate.mock.calls.at(-1)![0];
      expect(search(m.search).detectionView).toBeUndefined();
    });

    it('filters the accuracy view by detector only', () => {
      m.search = { detectionDetector: 'paymentRisk' };
      m.useShadowDetections.mockReturnValue(
        queryResult(list({ summary: [summaryRow(), summaryRow({ detector: 'paymentRisk' })] }))
      );
      renderAccuracy();
      expect(screen.getByTestId('shadow-detection-summary-paymentRisk-v1')).toBeTruthy();
      expect(screen.queryByTestId('shadow-detection-summary-signupNetworkBurst-v1')).toBeNull();
      expect(within(screen.getByTestId('admin-filter-bar')).queryByText(/Verdict/)).toBeNull();
    });

    it('keeps the verdict filter when the detector changes on the accuracy view', async () => {
      m.search = { detectionVerdict: 'confirmed_abuse' };
      renderAccuracy();
      fireEvent.click(screen.getByTestId('admin-filter-detector'));
      fireEvent.click(await screen.findByTestId('admin-filter-detector-paymentRisk'));
      const { search } = m.navigate.mock.calls.at(-1)![0];
      expect(search(m.search)).toMatchObject({
        detectionDetector: 'paymentRisk',
        detectionVerdict: 'confirmed_abuse',
        detectionView: 'accuracy',
      });
    });

    it('shows the verdict accuracy panel on the accuracy view only', () => {
      const { unmount } = renderTab();
      expect(screen.queryByTestId('verdict-eval-panel')).toBeNull();
      unmount();
      renderAccuracy();
      expect(screen.getByTestId('verdict-eval-panel')).toBeTruthy();
    });

    it('keeps the loaded statistics while a later load is pending or has failed', () => {
      const { rerender } = renderAccuracy();
      const rerenderWith = (over: object) => {
        m.useShadowDetections.mockReturnValue({ ...queryResult(list()), data: undefined, ...over });
        rerender(
          <CssVarsProvider theme={appTheme}>
            <ShadowDetectionsTab />
          </CssVarsProvider>
        );
        expect(screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1')).toBeTruthy();
      };
      rerenderWith({ isPending: true });
      rerenderWith({ isError: true, error: new Error('boom') });
    });
  });

  it('lists every verdict once the Verdict chip is cleared, not the Unreviewed default', async () => {
    renderTab();
    fireEvent.click(screen.getByTestId('admin-filter-clear-verdict-btn'));
    await waitFor(() => expect(m.navigate).toHaveBeenCalled());
    expect(lastSearchPatch()).toMatchObject({ detectionVerdict: 'all' });
  });

  it('clears the filters from a filtered empty state', async () => {
    m.search = { detectionDetector: 'signupNetworkBurst', detectionVerdict: 'confirmed_abuse' };
    m.useShadowDetections.mockReturnValue(queryResult(list({ data: [], summary: [] })));
    renderTab();
    expect(screen.getByText('No detections graded confirmed abuse')).toBeTruthy();

    const reset = screen.getByTestId('shadow-detection-reset-btn');
    expect(reset.textContent).toBe('Clear filters');
    fireEvent.click(reset);
    await waitFor(() => expect(m.navigate).toHaveBeenCalled());
    const patch = lastSearchPatch();
    expect(patch.detectionDetector).toBeUndefined();
    expect(patch.detectionVerdict).toBeUndefined();
  });

  it('shows the load error with a retry', () => {
    const query = { ...queryResult(list()), data: undefined, error: new Error('boom') };
    m.useShadowDetections.mockReturnValue(query);
    renderTab();
    expect(within(screen.getByTestId('admin-error-state')).getByText("Couldn't load detections.")).toBeTruthy();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(query.refetch).toHaveBeenCalledTimes(1);
  });

  it('disables grading for a support reader', () => {
    m.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
    m.useShadowDetections.mockReturnValue(queryResult(list({ data: [detection()] })));
    renderTab();
    expect(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`)).toBeDisabled();
  });

  it('renders a missing signal value as a muted dash', async () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({ signals: [{ key: 'ipSignups', label: 'Signups from one IP', observed: null, threshold: 1 }] }),
          ],
        })
      )
    );
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const signals = await screen.findByTestId('shadow-detection-signals');
    expect(screen.getByTestId('shadow-detection-signal-context').textContent).toContain(
      'Signups from one IP: - (threshold 1)'
    );
    expect(signals.textContent).not.toContain('n/a');
  });

  it('opens the verdict dialog from a row click and labels the review action', async () => {
    m.useShadowDetections.mockReturnValue(queryResult(list({ data: [detection()] })));
    renderTab();
    expect(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`)).toHaveAccessibleName('Review');
    fireEvent.click(within(screen.getByTestId(`shadow-detection-row-${DETECTION_ID}`)).getByText(detection().summary));
    expect(await screen.findByTestId('shadow-detection-signals')).toBeTruthy();
  });

  it('links every account the detection names in the verdict dialog', async () => {
    const userIds = ['b', 'c', 'd', 'e'].map(char => char.repeat(24));
    m.useShadowDetections.mockReturnValue(queryResult(list({ data: [detection({ userIds })] })));
    renderTab();
    openDetails();
    const details = screen.getByTestId(`shadow-detection-details-${DETECTION_ID}`);
    expect(within(details).getByText('+2 more')).toBeTruthy();

    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const actors = await screen.findByTestId('shadow-detection-dialog-actors');
    for (const userId of userIds) {
      expect(within(actors).getByTestId(`shadow-detection-dialog-user-link-${userId}`).getAttribute('href')).toBe(
        `/admin/users/${userId}`
      );
    }
    expect(within(actors).getByText('203.0.113.7 / Example Hosting / NL / Hosting')).toBeTruthy();
  });

  it('links a payment-risk detection to its Stripe payment in the verdict dialog', async () => {
    const payment = {
      paymentIntentId: 'pi_123',
      chargeId: 'ch_123',
      kind: 'credits' as const,
      outcome: 'succeeded' as const,
      amount: 10000,
      currency: 'usd',
      riskLevel: 'elevated',
      livemode: false,
    };
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [detection({ detector: 'paymentRisk', wouldAction: 'contain', network: null, payment })],
          summary: [summaryRow({ detector: 'paymentRisk' })],
        })
      )
    );
    renderTab();
    openDetails();
    const row = screen.getByTestId(`shadow-detection-row-${DETECTION_ID}`);
    expect(within(row).getByText('Payment risk')).toBeTruthy();
    expect(screen.getByTestId(`shadow-detection-stripe-link-${DETECTION_ID}`).getAttribute('href')).toBe(
      'https://dashboard.stripe.com/test/payments/pi_123'
    );

    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const evidence = await screen.findByTestId('shadow-detection-dialog-payment');
    expect(within(evidence).getByText('credits payment succeeded, 100.00 USD, Radar risk elevated')).toBeTruthy();
    expect(within(evidence).getByText('Stripe test mode')).toBeTruthy();
    expect(within(evidence).getByTestId('shadow-detection-dialog-stripe-link').getAttribute('href')).toBe(
      'https://dashboard.stripe.com/test/payments/pi_123'
    );
  });

  it('links a live-mode payment to the live Stripe Dashboard', () => {
    const payment = {
      paymentIntentId: 'pi_123',
      chargeId: 'ch_123',
      kind: 'credits' as const,
      outcome: 'succeeded' as const,
      amount: 10000,
      currency: 'usd',
      riskLevel: 'elevated',
      livemode: true,
    };
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [detection({ detector: 'paymentRisk', wouldAction: 'contain', network: null, payment })],
          summary: [summaryRow({ detector: 'paymentRisk' })],
        })
      )
    );
    renderTab();
    openDetails();
    expect(screen.getByTestId(`shadow-detection-stripe-link-${DETECTION_ID}`).getAttribute('href')).toBe(
      'https://dashboard.stripe.com/payments/pi_123'
    );
  });

  it('formats a payment amount in the currency minor unit', () => {
    expect(formatPaymentAmount({ amount: 10000, currency: 'usd' })).toBe('100.00 USD');
    expect(formatPaymentAmount({ amount: 1500, currency: 'jpy' })).toBe('1500 JPY');
    expect(formatPaymentAmount({ amount: null, currency: 'usd' })).toBe('Unknown amount');
  });

  const [direct1, direct2, direct3, transitive] = ['b', 'c', 'd', 'e'].map(char => char.repeat(24));
  const campaignGroup = (): CampaignGroupRow => ({
    policyVersion: 1,
    window: { from: '2026-10-27T10:00:00.000Z', to: '2026-10-30T10:00:00.000Z' },
    firstObservedAt: '2026-10-29T10:00:00.000Z',
    lastObservedAt: '2026-10-30T10:00:00.000Z',
    members: [
      { userId: direct1, membership: 'direct', linkCount: 3, signedUpAt: '2026-10-29T09:00:00.000Z' },
      { userId: direct2, membership: 'direct', linkCount: 2, signedUpAt: '2026-10-29T09:01:00.000Z' },
      { userId: direct3, membership: 'direct', linkCount: 2, signedUpAt: '2026-10-29T09:02:00.000Z' },
      { userId: transitive, membership: 'transitive', linkCount: 1, signedUpAt: '2026-10-29T09:03:00.000Z' },
    ],
    links: [],
    evidence: [
      {
        relationship: 'fingerprint',
        axis: 'client',
        value: 't13d1516h2_8daaf6152771_02713d6af862',
        label: 'Client fingerprint t13d1516h2_8daaf6152771_02713d6af862',
        population: 3,
        userIds: [direct1, direct2, direct3],
      },
    ],
    ignored: [
      {
        relationship: 'mailDomain',
        value: 'gmail.com',
        population: 412,
        reason: 'personalMailProvider',
        memberCount: 4,
      },
    ],
    unknown: { fingerprint: 1, network: 0 },
    truncated: false,
    totals: { direct: 3, transitive: 1, links: 4 },
  });
  const openCampaignDialog = async (group: CampaignGroupRow, overrides: Partial<ShadowDetectionListResponse> = {}) => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              detector: 'accountCampaign',
              network: null,
              userIds: [direct1, direct2, direct3, transitive],
              group,
            }),
          ],
          ...overrides,
        })
      )
    );
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    return screen.findByTestId('shadow-detection-campaign-group');
  };

  it('shows how each campaign member is linked, and what was discounted, in the verdict dialog', async () => {
    const evidence = await openCampaignDialog(campaignGroup());

    expect(screen.getByTestId(`shadow-detection-campaign-membership-${transitive}`).textContent).toBe('Transitive');
    expect(screen.getByTestId(`shadow-detection-campaign-membership-${direct1}`).textContent).toBe('Direct');
    expect(within(evidence).getByTestId(`shadow-detection-dialog-user-link-${direct1}`).getAttribute('href')).toBe(
      `/admin/users/${direct1}`
    );
    expect(within(evidence).getByText(/3 direct, 1 transitive, 4 links/)).toBeTruthy();
    expect(
      within(screen.getByTestId('shadow-detection-campaign-evidence')).getByText(
        'Client fingerprint t13d1516h2_8daaf6152771_02713d6af862 (3 members; shared by 3 scanned accounts)'
      )
    ).toBeTruthy();
    expect(screen.getByTestId('shadow-detection-campaign-ignored').textContent).toContain(
      'gmail.com: personal mail provider (4 members; shared by 412 scanned accounts)'
    );
    expect(screen.getByTestId('shadow-detection-campaign-unknown').textContent).toBe(
      'Not captured, so neither for nor against a link: client fingerprint for 1 member.'
    );
    expect(screen.queryByTestId('shadow-detection-campaign-truncated')).toBeNull();
  });

  it('shows spend for the matching campaign member in the verdict dialog', async () => {
    const group = campaignGroup();
    const evidence = await openCampaignDialog(group, {
      accounts: group.members.map(({ userId }) => ({
        userId,
        status: 'active',
        signupMethod: null,
        currentCredits: null,
        activeApiKeys: 0,
        sameMailboxAccounts: 0,
      })),
      spendingNow: [{ detectionId: DETECTION_ID, userId: direct3, credits: 30, organizationCredits: 0 }],
    });

    expect(within(evidence).getByTestId(`shadow-detection-dialog-account-${direct3}-spend-spending-now`)).toBeVisible();
    expect(within(evidence).queryByTestId(`shadow-detection-dialog-account-${direct1}-spend-spending-now`)).toBeNull();
  });

  it('offers a Watch button only on account-campaign rows, flagged incomplete when the group is truncated', () => {
    renderTab();
    expect(screen.queryByTestId('watch-accounts-stub')).toBeNull();

    m.useShadowDetections.mockReturnValue(
      queryResult(list({ data: [detection({ detector: 'accountCampaign', network: null, group: campaignGroup() })] }))
    );
    const { unmount } = renderTab();
    expect(screen.getByTestId('watch-accounts-stub')).toHaveAttribute('data-label', 'Watch');
    expect(screen.getByTestId('watch-accounts-stub')).toHaveAttribute('data-incomplete', 'false');
    unmount();

    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              detector: 'accountCampaign',
              network: null,
              group: { ...campaignGroup(), truncated: true },
            }),
          ],
        })
      )
    );
    renderTab();
    expect(screen.getByTestId('watch-accounts-stub')).toHaveAttribute('data-incomplete', 'true');
    expect(screen.getByTestId('watch-accounts-stub')).toHaveAttribute(
      'data-hint',
      'This group was cut to its stored cap, so it cannot be saved as a watch.'
    );
  });

  it('ignores verdict shortcuts from the nested Watch campaign dialog', async () => {
    m.realWatch = true;
    await openCampaignDialog(campaignGroup());
    const dialog = screen.getByTestId('shadow-detection-verdict-dialog');
    const selected = within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse');
    fireEvent.click(selected);
    fireEvent.click(within(dialog).getByTestId('watch-accounts-open-btn'));
    const watchDialog = await screen.findByTestId('watch-accounts-dialog');
    const cancel = within(watchDialog).getByTestId('watch-accounts-dialog-cancel-btn');
    cancel.focus();
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: '2' });
    expect(selected).toBeChecked();
    expect(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human')).not.toBeChecked();
  });

  it('notes a truncated campaign group and hides empty ignored and unknown lists', async () => {
    await openCampaignDialog({
      ...campaignGroup(),
      ignored: [],
      unknown: { fingerprint: 0, network: 0 },
      truncated: true,
    });

    expect(screen.getByTestId('shadow-detection-campaign-truncated')).toBeTruthy();
    expect(screen.queryByTestId('shadow-detection-campaign-ignored')).toBeNull();
    expect(screen.queryByTestId('shadow-detection-campaign-unknown')).toBeNull();
  });

  it('shows a failed verdict as an error in the dialog', async () => {
    m.verdictError = new Error('Rate limit reached');
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
    expect(within(dialog).getByTestId('shadow-detection-verdict-error').textContent).toContain('Rate limit reached');
  });

  const openAndSubmit = async () => {
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
    return dialog;
  };

  it('submits the verdict against the revision it was decided on and closes', async () => {
    m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
    await openAndSubmit();

    await waitFor(() =>
      expect(m.mutateAsync).toHaveBeenCalledWith({
        id: DETECTION_ID,
        expectedRevision: 4,
        verdict: 'confirmed_abuse',
        reason: 'Reviewed account activity',
      })
    );
    await waitFor(() => expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull());
  });

  it('keeps the dialog open with the latest detection when another admin graded it first', async () => {
    const graded = detection({
      verdict: 'legitimate_human',
      revision: 5,
      verdicts: [
        {
          verdict: 'legitimate_human',
          reason: 'Known customer or integration',
          reviewerId: 'dddddddddddddddddddddddd',
          reviewedAt: '2026-10-31T09:00:00.000Z',
          source: 'reinstatement',
        },
      ],
    });
    m.mutateAsync.mockResolvedValueOnce({ status: 'conflict', item: graded, message: 'Graded by someone else.' });
    await openAndSubmit();

    expect((await screen.findByTestId('shadow-detection-verdict-conflict')).textContent).toContain(
      'Graded by someone else.'
    );
    const dialog = screen.getByTestId('shadow-detection-verdict-dialog');
    expect(within(dialog).getByText('View review')).toBeTruthy();
    expect(
      within(screen.getByTestId('shadow-detection-history')).getByText('Known customer or integration')
    ).toBeTruthy();
    expect(screen.getByTestId('shadow-detection-history-source').textContent).toBe(
      'Automatic: account reinstated by reviewer dddddddddddddddddddddddd'
    );

    // Re-deciding sends the revision the admin now sees.
    m.mutateAsync.mockResolvedValueOnce({ status: 'recorded', item: graded });
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
    await waitFor(() =>
      expect(m.mutateAsync).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 5 }))
    );
  });

  it('falls back to a generic conflict message when the server sends none', async () => {
    m.mutateAsync.mockResolvedValueOnce({ status: 'conflict', item: detection({ revision: 5 }), message: null });
    await openAndSubmit();
    expect((await screen.findByTestId('shadow-detection-verdict-conflict')).textContent).toContain(
      'Another admin graded this detection first.'
    );
  });

  describe('triage', () => {
    const ACTOR = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const PEER = 'cccccccccccccccccccccccc';
    const SPEND_ID = 'eeeeeeeeeeeeeeeeeeeeeeee';
    const OTHER_ID = 'ffffffffffffffffffffffff';
    const burst = detection({ userIds: [ACTOR] });
    const spend = detection({
      id: SPEND_ID,
      detector: 'youngAccountSpend',
      userIds: [ACTOR],
      network: null,
      summary: 'Spent 900 credits in its first day',
      revision: 1,
    });
    const other = detection({ id: OTHER_ID, userIds: ['dddddddddddddddddddddddd'], revision: 2 });
    const triageList = () =>
      list({
        data: [burst, spend, other],
        accounts: [
          { userId: ACTOR, status: 'suspended', signupMethod: 'google', currentCredits: 0, activeApiKeys: 1 },
          { userId: PEER, status: 'active', signupMethod: 'email', currentCredits: 1500, activeApiKeys: 0 },
        ],
        burstPeers: [{ detectionId: DETECTION_ID, userIds: [PEER], truncated: false }],
      });

    /** triageList with ACTOR, suspended there, given `status`. */
    const triageListWithActor = (status: 'active' | 'suspended') => {
      const data = triageList();
      return { ...data, accounts: data.accounts.map(entry => (entry.userId === ACTOR ? { ...entry, status } : entry)) };
    };

    beforeEach(() => {
      m.useShadowDetections.mockReturnValue(queryResult(triageList()));
    });

    const openDialog = async (id = DETECTION_ID) => {
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${id}`));
      return screen.findByTestId('shadow-detection-verdict-dialog');
    };

    it("shows each account's status, signup method, balance and API keys in the row and the dialog", async () => {
      renderTab();
      openDetails();
      const account = `shadow-detection-account-${DETECTION_ID}-${ACTOR}`;
      expect(screen.getByTestId(`${account}-status`).textContent).toBe('Suspended');
      expect(screen.getByTestId(`${account}-facts`).textContent).toBe('google / 1 API key');
      expect(screen.getByTestId(`${account}-spend-text`).textContent).toBe('balance 0 credits');

      const dialog = await openDialog();
      expect(within(dialog).getByTestId(`shadow-detection-dialog-account-${ACTOR}-status`).textContent).toBe(
        'Suspended'
      );
    });

    it('says by count only when a named account shares its mailbox, in the row and the dialog', async () => {
      m.useShadowDetections.mockReturnValue(
        queryResult(
          list({
            data: [burst],
            accounts: [
              {
                userId: ACTOR,
                status: 'active',
                signupMethod: 'otc',
                currentCredits: 0,
                activeApiKeys: 0,
                sameMailboxAccounts: 1,
              },
            ],
          })
        )
      );
      renderTab();
      openDetails();
      const chip = screen.getByTestId(`shadow-detection-same-mailbox-${DETECTION_ID}`);
      expect(chip.textContent).toBe('Same mailbox as 1 account');
      expect(chip.closest('[tabindex="0"]')?.getAttribute('aria-label')).toBe('Same mailbox as 1 account');

      const dialog = await openDialog();
      expect(within(dialog).getByTestId('shadow-detection-dialog-same-mailbox').textContent).toBe(
        'Same mailbox as 1 account'
      );
    });

    it('shows no mailbox chip when no named account shares its mailbox', () => {
      renderTab();
      openDetails();
      expect(screen.queryByTestId(`shadow-detection-same-mailbox-${DETECTION_ID}`)).toBeNull();
    });

    it("lists a burst's other signups in the row and the dialog", async () => {
      renderTab();
      openDetails();
      const peers = screen.getByTestId(`shadow-detection-burst-peers-${DETECTION_ID}`);
      expect(peers.textContent).toContain('1 other account');
      expect(
        within(peers).getByTestId(`shadow-detection-burst-peer-link-${DETECTION_ID}-${PEER}`).getAttribute('href')
      ).toBe(`/admin/users/${PEER}`);

      const dialog = await openDialog();
      const dialogPeers = within(dialog).getByTestId('shadow-detection-dialog-burst-peers');
      expect(within(dialogPeers).getByTestId(`shadow-detection-dialog-account-${PEER}-facts`).textContent).toBe(
        'email'
      );
      expect(within(dialogPeers).getByTestId(`shadow-detection-dialog-account-${PEER}-spend-text`).textContent).toBe(
        'balance 1,500 credits'
      );
    });

    describe('account spend line', () => {
      const caseAccountOf = (userId: string, spent30d: number) => ({
        userId,
        status: 'active' as const,
        maskedEmail: null,
        username: null,
        signedUpAt: null,
        spent30d,
        grantCredits: 2000,
        balance: 0,
        activeApiKeys: 1,
        shape: {
          randomPlusTag: false,
          dottedGmail: false,
          disposableDomain: false,
          aliasDomain: false,
          generatedLocalPart: false,
          keyboardMashUsername: false,
        },
      });
      const spendLine = `shadow-detection-account-${DETECTION_ID}-${ACTOR}-spend`;

      it('shows the balance, 30-day spend and latest key use in the row and the dialog', async () => {
        const keyUse = new Date(Date.now() - 4 * 60_000).toISOString();
        m.useShadowDetections.mockReturnValue(
          queryResult({
            ...triageList(),
            caseAccounts: [caseAccountOf(ACTOR, 1623)],
            accountActivity: [{ userId: ACTOR, lastApiKeyUseAt: keyUse, receivedSignupGrant: true }],
          })
        );
        renderTab();
        openDetails();

        expect(screen.getByTestId(`${spendLine}-text`).textContent).toBe(
          'balance 0 credits | spent 1,623 in 30d | key used 4 minutes ago'
        );
        expect(screen.getByTestId(`${spendLine}-key`).getAttribute('dateTime')).toBe(keyUse);
        expect(screen.queryByTestId(`${spendLine}-no-grant`)).toBeNull();

        const dialog = await openDialog();
        expect(within(dialog).getByTestId(`shadow-detection-dialog-account-${ACTOR}-spend-text`).textContent).toContain(
          'spent 1,623 in 30d'
        );
      });

      it('shows zero spend, a never-used key and the no-grant marker for an idle account', () => {
        m.useShadowDetections.mockReturnValue(
          queryResult({
            ...triageList(),
            caseAccounts: [caseAccountOf(ACTOR, 0)],
            accountActivity: [{ userId: ACTOR, lastApiKeyUseAt: null, receivedSignupGrant: false }],
          })
        );
        renderTab();
        openDetails();

        expect(screen.getByTestId(`${spendLine}-text`).textContent).toBe(
          'balance 0 credits | spent 0 in 30d | key never used'
        );
        expect(screen.getByTestId(`${spendLine}-no-grant`).textContent).toBe('No signup grant');
      });

      it('shows no marker for an account that predates staged grants', () => {
        m.useShadowDetections.mockReturnValue(
          queryResult({
            ...triageList(),
            accountActivity: [{ userId: ACTOR, lastApiKeyUseAt: null, receivedSignupGrant: null }],
          })
        );
        renderTab();
        openDetails();

        expect(screen.queryByTestId(`${spendLine}-no-grant`)).toBeNull();
      });

      it('marks an unreviewed row whose account was charged after detection, in the row and the dialog', async () => {
        m.useShadowDetections.mockReturnValue(
          queryResult({
            ...triageListWithActor('active'),
            spendingNow: [
              { detectionId: DETECTION_ID, userId: ACTOR, credits: 1623, organizationCredits: 0 },
              { detectionId: SPEND_ID, userId: ACTOR, credits: 40, organizationCredits: 0 },
            ],
          })
        );
        renderTab();

        expect(screen.getByTestId(`shadow-detection-credits-${DETECTION_ID}-spending-now`).textContent).toBe(
          'Spending now'
        );
        expect(screen.getByTestId(`shadow-detection-credits-${SPEND_ID}-spending-now`)).toBeTruthy();
        expect(screen.queryByTestId(`shadow-detection-credits-${OTHER_ID}-spending-now`)).toBeNull();
        const dialog = await openDialog();
        expect(within(dialog).getByTestId(`shadow-detection-dialog-account-${ACTOR}-spend-spending-now`)).toBeTruthy();
      });

      it('says spending is unknown on unreviewed rows and in the dialog when the read failed', async () => {
        m.useShadowDetections.mockReturnValue(
          queryResult({
            ...triageListWithActor('active'),
            data: [burst, { ...burst, id: SPEND_ID, verdict: 'confirmed_abuse' }],
            spendingNow: null,
          })
        );
        renderTab();

        expect(screen.getByTestId(`shadow-detection-credits-${DETECTION_ID}-spending-now`)).toHaveTextContent(
          'Spending unknown'
        );
        expect(screen.queryByTestId(`shadow-detection-credits-${SPEND_ID}-spending-now`)).toBeNull();
        const dialog = await openDialog();
        expect(
          within(dialog).getByTestId(`shadow-detection-dialog-account-${ACTOR}-spend-spending-now`)
        ).toHaveTextContent('Spending unknown');
      });

      it.each([
        ['spending', [{ detectionId: DETECTION_ID, userId: ACTOR, credits: 1623, organizationCredits: 0 }]],
        ['unknown', null],
      ])(
        'shows no %s marker while the account is suspended, and shows it once reinstated',
        async (_status, spendingNow) => {
          const withStatus = (status: 'active' | 'suspended') =>
            queryResult({ ...triageListWithActor(status), spendingNow });
          m.useShadowDetections.mockReturnValue(withStatus('suspended'));
          const suspendedTab = renderTab();
          expect(screen.getByTestId(`shadow-detection-credits-${DETECTION_ID}`)).toBeTruthy();
          expect(screen.queryByTestId(`shadow-detection-credits-${DETECTION_ID}-spending-now`)).toBeNull();
          const dialog = await openDialog();
          const dialogLine = `shadow-detection-dialog-account-${ACTOR}-spend`;
          expect(within(dialog).getByTestId(dialogLine)).toBeTruthy();
          expect(within(dialog).queryByTestId(`${dialogLine}-spending-now`)).toBeNull();
          suspendedTab.unmount();

          const groupedTab = renderTab();
          fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));
          const headerLine = `shadow-detection-group-account-${ACTOR}-spend`;
          expect(screen.getByTestId(headerLine)).toBeTruthy();
          expect(screen.queryByTestId(`${headerLine}-spending-now`)).toBeNull();
          groupedTab.unmount();

          m.useShadowDetections.mockReturnValue(withStatus('active'));
          renderTab();
          expect(screen.getByTestId(`shadow-detection-credits-${DETECTION_ID}-spending-now`)).toBeTruthy();
        }
      );

      it('shows no spending marker on a reviewed row', () => {
        m.useShadowDetections.mockReturnValue(
          queryResult({
            ...triageListWithActor('active'),
            data: [{ ...burst, verdict: 'confirmed_abuse' }],
            spendingNow: [{ detectionId: DETECTION_ID, userId: ACTOR, credits: 1623, organizationCredits: 0 }],
          })
        );
        renderTab();

        expect(screen.queryByTestId(`shadow-detection-credits-${DETECTION_ID}-spending-now`)).toBeNull();
      });

      it('falls back to the balance alone when the spend and activity reads came back empty', () => {
        renderTab();
        openDetails();

        expect(screen.getByTestId(`${spendLine}-text`).textContent).toBe('balance 0 credits');
        expect(screen.queryByTestId(`${spendLine}-key`)).toBeNull();
      });
    });

    describe('bulk confirm and suspend', () => {
      const select = (id: string) =>
        fireEvent.click(within(screen.getByTestId(`admin-table-select-${id}`)).getByRole('checkbox'));
      const lastDialogProps = () => m.bulkDialogProps.mock.calls.at(-1)?.[0];

      it('suspends the distinct accounts of the selection with the multi-account reason and zeroed credits', () => {
        renderTab();
        select(DETECTION_ID);
        select(OTHER_ID);

        const button = screen.getByTestId('shadow-detection-bulk-suspend-btn');
        expect(button).toHaveTextContent('Confirm abuse and suspend 2 accounts');
        expect(button).toHaveAttribute('aria-label', 'Confirm abuse and suspend 2 accounts');
        fireEvent.click(button);
        fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));

        expect(lastDialogProps()).toEqual({
          type: 'suspend',
          target: { kind: 'ids', userIds: [ACTOR, 'dddddddddddddddddddddddd'] },
          initialReason: { preset: null, note: 'Multiple accounts to obtain free credits' },
          initialSetCreditsToZero: true,
          detectionGrade: {
            items: [
              { id: DETECTION_ID, expectedRevision: 4 },
              { id: OTHER_ID, expectedRevision: 2 },
            ],
          },
        });
        expect(screen.queryByTestId('admin-bulk-action-bar')).toBeNull();
      });

      it('counts an account two selected detections share once, and pre-fills nothing for a mixed selection', () => {
        renderTab();
        select(DETECTION_ID);
        select(SPEND_ID);

        fireEvent.click(screen.getByTestId('shadow-detection-bulk-suspend-btn'));
        expect(screen.getByTestId('shadow-detection-bulk-suspend-btn')).toHaveTextContent(
          'Confirm abuse and suspend 1 account'
        );
        fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));

        expect(lastDialogProps()).toMatchObject({
          target: { kind: 'ids', userIds: [ACTOR] },
          initialReason: undefined,
          initialSetCreditsToZero: false,
        });
      });

      it('names the detections the batch did not grade', () => {
        m.bulkDetectionGrade = { graded: 1, notGraded: 1 };
        renderTab();
        select(DETECTION_ID);
        select(OTHER_ID);

        fireEvent.click(screen.getByTestId('shadow-detection-bulk-suspend-btn'));
        fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));

        expect(screen.getByText(/1 detection was not graded confirmed abuse/)).toBeTruthy();
      });

      it('is disabled without the suspend permission', () => {
        m.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
        renderTab();
        select(DETECTION_ID);

        expect(screen.getByTestId('shadow-detection-bulk-suspend-btn')).toBeDisabled();
      });
    });

    it('counts API keys in the plural and leaves out an unknown balance', () => {
      expect(
        formatAccountFacts({
          userId: ACTOR,
          status: 'deleted',
          signupMethod: 'email',
          currentCredits: null,
          activeApiKeys: 2,
        })
      ).toBe('email / 2 API keys');
    });

    it("badges an account's open detections and grades them together by default", async () => {
      m.bulkMutateAsync.mockResolvedValue({ graded: [burst, spend], conflicts: [], missing: [], failed: [] });
      renderTab();
      openDetails();
      expect(screen.getByTestId(`shadow-detection-related-${DETECTION_ID}`).textContent).toBe('2 open detections');
      expect(screen.queryByTestId(`shadow-detection-related-${OTHER_ID}`)).toBeNull();

      const dialog = await openDialog();
      expect(within(dialog).getByTestId('shadow-detection-apply-related-checkbox')).toBeChecked();
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));

      await waitFor(() =>
        expect(m.bulkMutateAsync).toHaveBeenCalledWith({
          items: [
            { id: DETECTION_ID, expectedRevision: 4 },
            { id: SPEND_ID, expectedRevision: 1 },
          ],
          verdict: 'confirmed_abuse',
          reason: 'Reviewed account activity',
        })
      );
      expect(m.mutateAsync).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull());
    });

    it("never relates a multi-account row, so one account's verdict cannot grade another's", () => {
      const CAMPAIGN_ID = '111111111111111111111111';
      const campaign = detection({ id: CAMPAIGN_ID, detector: 'accountCampaign', userIds: [ACTOR, PEER], revision: 3 });
      const related = relatedUnreviewed([burst, spend, campaign, other]);

      expect(related.get(DETECTION_ID)?.map(row => row.id)).toEqual([SPEND_ID]);
      expect(related.get(SPEND_ID)?.map(row => row.id)).toEqual([DETECTION_ID]);
      expect(related.has(CAMPAIGN_ID)).toBe(false);
      expect(related.has(OTHER_ID)).toBe(false);
    });

    it("hides the campaign row from an account's apply-to-all in the dialog", async () => {
      const CAMPAIGN_ID = '111111111111111111111111';
      const campaign = detection({ id: CAMPAIGN_ID, detector: 'accountCampaign', userIds: [ACTOR, PEER], revision: 3 });
      m.useShadowDetections.mockReturnValue(queryResult({ ...triageList(), data: [burst, campaign, other] }));
      renderTab();
      expect(screen.queryByTestId(`shadow-detection-related-${DETECTION_ID}`)).toBeNull();
      expect(screen.queryByTestId(`shadow-detection-related-${CAMPAIGN_ID}`)).toBeNull();

      showCaseDetections();
      const dialog = await openDialog(CAMPAIGN_ID);
      expect(within(dialog).queryByTestId('shadow-detection-apply-related-checkbox')).toBeNull();
    });

    it('counts a graded row only by the open detections beside it', () => {
      m.useShadowDetections.mockReturnValue(
        queryResult({ ...triageList(), data: [{ ...burst, verdict: 'legitimate_human' }, spend, other] })
      );
      renderTab();
      openDetails();
      expect(screen.getByTestId(`shadow-detection-related-${DETECTION_ID}`).textContent).toBe('1 open detection');
    });

    it('shows a truncated burst even when the scan returned no peer ids', () => {
      m.useShadowDetections.mockReturnValue(
        queryResult({ ...triageList(), burstPeers: [{ detectionId: DETECTION_ID, userIds: [], truncated: true }] })
      );
      renderTab();
      openDetails();
      expect(screen.getByTestId(`shadow-detection-burst-peers-${DETECTION_ID}`).textContent).toContain('0+ other');
    });

    it('drops a selected row that leaves the list from the bulk bar', () => {
      const { rerender } = renderTab();
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${SPEND_ID}`)).getByRole('checkbox'));
      expect(screen.getByTestId('admin-bulk-action-bar').textContent).toContain('1 selected');

      m.useShadowDetections.mockReturnValue(queryResult({ ...triageList(), data: [burst, other] }));
      rerender(
        <CssVarsProvider theme={appTheme}>
          <ShadowDetectionsTab />
        </CssVarsProvider>
      );
      expect(screen.queryByTestId('admin-bulk-action-bar')).toBeNull();
      expect(screen.queryByTestId('shadow-detection-bulk-verdict-dialog')).toBeNull();
    });

    it.each([{ detectionDetector: 'youngAccountSpend' }, { detectionVerdict: 'all' }])(
      'clears all-matching selection and dialogs on URL filter changes and back navigation: %j',
      async search => {
        const { rerender } = renderTab();
        const rerenderTab = () =>
          rerender(
            <CssVarsProvider theme={appTheme}>
              <ShadowDetectionsTab />
            </CssVarsProvider>
          );
        fireEvent.click(within(screen.getByTestId(`admin-table-select-${SPEND_ID}`)).getByRole('checkbox'));
        fireEvent.click(screen.getByTestId('admin-select-all-matching-btn'));
        expect(screen.getByTestId('admin-bulk-action-bar')).toHaveTextContent('3 selected');
        fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
        expect(screen.getByTestId('shadow-detection-bulk-verdict-dialog')).toBeTruthy();

        m.search = search;
        m.useShadowDetections.mockReturnValue({ ...queryResult(list({ data: [spend] })), isPlaceholderData: true });
        rerenderTab();
        expect(screen.queryByTestId('admin-bulk-action-bar')).toBeNull();
        expect(screen.queryByTestId('shadow-detection-bulk-verdict-dialog')).toBeNull();

        fireEvent.click(within(screen.getByTestId(`admin-table-select-${SPEND_ID}`)).getByRole('checkbox'));
        expect(screen.getByTestId('admin-bulk-action-bar')).toHaveTextContent('1 selected');
        m.useShadowDetections.mockReturnValue({ ...queryResult(list({ data: [spend] })), isPlaceholderData: false });
        rerenderTab();
        expect(screen.queryByTestId('admin-bulk-action-bar')).toBeNull();

        fireEvent.click(within(screen.getByTestId(`admin-table-select-${SPEND_ID}`)).getByRole('checkbox'));
        fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
        m.search = {};
        m.useShadowDetections.mockReturnValue(queryResult(triageList()));
        rerenderTab();
        expect(screen.queryByTestId('admin-bulk-action-bar')).toBeNull();
        expect(screen.queryByTestId('shadow-detection-bulk-verdict-dialog')).toBeNull();
        expect(m.bulkMutateAsync).not.toHaveBeenCalled();

        m.bulkMutateAsync.mockResolvedValueOnce({ graded: [other], conflicts: [], missing: [], failed: [] });
        fireEvent.click(within(screen.getByTestId(`admin-table-select-${OTHER_ID}`)).getByRole('checkbox'));
        fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
        const dialog = screen.getByTestId('shadow-detection-bulk-verdict-dialog');
        fireEvent.keyDown(document.body, { key: '1' });
        fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-reason-input-preset-0'));
        fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-confirm-btn'));
        await waitFor(() =>
          expect(m.bulkMutateAsync).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [{ id: OTHER_ID, expectedRevision: other.revision }],
            })
          )
        );
      }
    );

    it('keeps the opened bulk targets and revisions when a background refresh changes the list', async () => {
      const revised = { ...spend, revision: 2, verdict: 'legitimate_human' as const };
      const added = detection({ id: '999999999999999999999999' });
      m.bulkMutateAsync.mockResolvedValueOnce({
        graded: [burst, other],
        conflicts: [revised],
        missing: [],
        failed: [],
      });
      const { rerender } = renderTab();
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${SPEND_ID}`)).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('admin-select-all-matching-btn'));
      fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [burst, revised, other, added] })));
      rerender(
        <CssVarsProvider theme={appTheme}>
          <ShadowDetectionsTab />
        </CssVarsProvider>
      );
      const dialog = screen.getByTestId('shadow-detection-bulk-verdict-dialog');
      expect(dialog).toHaveTextContent('Record verdict on 3 detections');
      fireEvent.keyDown(document.body, { key: '1' });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-confirm-btn'));
      await waitFor(() =>
        expect(m.bulkMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              { id: burst.id, expectedRevision: burst.revision },
              { id: spend.id, expectedRevision: 1 },
              { id: other.id, expectedRevision: other.revision },
            ],
          })
        )
      );
      expect(screen.getByTestId('shadow-detection-bulk-notice')).toHaveTextContent(
        '1 detection changed since this page loaded'
      );
    });

    it('keeps related account targets and revisions as reviewed while its dialog is open', async () => {
      const revised = { ...spend, revision: 2, verdict: 'legitimate_human' as const };
      const added = detection({ id: '999999999999999999999999', userIds: [ACTOR] });
      m.bulkMutateAsync.mockResolvedValueOnce({ graded: [burst], conflicts: [revised], missing: [], failed: [] });
      const { rerender } = renderTab();
      await openDialog();
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [burst, revised, other, added] })));
      rerender(
        <CssVarsProvider theme={appTheme}>
          <ShadowDetectionsTab />
        </CssVarsProvider>
      );
      const dialog = screen.getByTestId('shadow-detection-verdict-dialog');
      fireEvent.keyDown(document.body, { key: '1' });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
      await waitFor(() =>
        expect(m.bulkMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              { id: burst.id, expectedRevision: burst.revision },
              { id: spend.id, expectedRevision: 1 },
            ],
          })
        )
      );
    });

    it.each(['conflict', 'failed'] as const)(
      'prunes completed related targets before retrying an own-row %s',
      async status => {
        const retained = detection({ id: '999999999999999999999999', userIds: [ACTOR], revision: 2 });
        const revised = { ...retained, revision: 3 };
        const own = { ...burst, revision: 5 };
        m.useShadowDetections.mockReturnValue(queryResult(list({ data: [burst, spend, retained] })));
        m.bulkMutateAsync
          .mockResolvedValueOnce({
            graded: [spend],
            conflicts: status === 'conflict' ? [own, revised] : [revised],
            missing: [],
            failed: status === 'failed' ? [burst.id] : [],
          })
          .mockResolvedValueOnce({ graded: [own, revised], conflicts: [], missing: [], failed: [] });
        renderTab();
        const dialog = await openDialog();
        fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
        fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
        const save = within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn');
        fireEvent.click(save);
        await screen.findByTestId(`shadow-detection-verdict-${status === 'conflict' ? 'conflict' : 'error'}`);
        await waitFor(() => expect(save).toBeEnabled());
        fireEvent.click(save);
        await waitFor(() => expect(m.bulkMutateAsync).toHaveBeenCalledTimes(2));
        expect(m.bulkMutateAsync.mock.calls[1][0].items).toEqual([
          { id: burst.id, expectedRevision: status === 'conflict' ? own.revision : burst.revision },
          { id: retained.id, expectedRevision: revised.revision },
        ]);
      }
    );

    it('grades only the open detection when the account box is cleared', async () => {
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: burst });
      renderTab();
      const dialog = await openDialog();
      fireEvent.click(within(dialog).getByTestId('shadow-detection-apply-related-checkbox'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));

      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ id: DETECTION_ID, verdict: 'legitimate_human' })
        )
      );
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    it('picks a verdict with the number keys, but not while typing a note', async () => {
      renderTab();
      const dialog = await openDialog();

      fireEvent.keyDown(document.body, { key: '2' });
      expect(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human')).toBeChecked();

      const note = within(dialog).getByRole('textbox');
      fireEvent.keyDown(note, { key: '4' });
      expect(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human')).toBeChecked();

      fireEvent.keyDown(document.body, { key: '1' });
      expect(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).toBeChecked();
    });

    it('saves and opens the next unreviewed detection, keeping the reason', async () => {
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: other });
      renderTab();
      const dialog = await openDialog(OTHER_ID);
      fireEvent.keyDown(document.body, { key: '3' });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-secondary-btn'));

      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ id: OTHER_ID, verdict: 'legitimate_automation' })
        )
      );
      // Wraps to the first unreviewed row; its verdict starts blank.
      const next = await screen.findByTestId('shadow-detection-verdict-dialog');
      await waitFor(() => expect(within(next).getByText(burst.summary)).toBeTruthy());
      expect(within(next).getByTestId('shadow-detection-verdict-option-legitimate_automation')).not.toBeChecked();
      expect(within(next).getByTestId('shadow-detection-verdict-dialog-hint').textContent).toContain('Pick a verdict');
    });

    it('records one verdict on the selected detections and reports the ones that moved', async () => {
      m.bulkMutateAsync.mockResolvedValue({
        graded: [other],
        conflicts: [{ ...spend, verdict: 'legitimate_human' }],
        missing: [],
        failed: [],
      });
      renderTab();
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${SPEND_ID}`)).getByRole('checkbox'));
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${OTHER_ID}`)).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));

      const dialog = await screen.findByTestId('shadow-detection-bulk-verdict-dialog');
      expect(within(dialog).getByText('Record verdict on 2 detections')).toBeTruthy();
      fireEvent.keyDown(document.body, { key: '1' });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-reason-input-preset-1'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-confirm-btn'));

      await waitFor(() =>
        expect(m.bulkMutateAsync).toHaveBeenCalledWith({
          items: [
            { id: SPEND_ID, expectedRevision: 1 },
            { id: OTHER_ID, expectedRevision: 2 },
          ],
          verdict: 'confirmed_abuse',
          reason: 'Matches a known abuse pattern',
        })
      );
      expect((await screen.findByTestId('shadow-detection-bulk-notice')).textContent).toContain(
        '1 detection changed since this page loaded'
      );
      expect(screen.queryByTestId('shadow-detection-bulk-verdict-dialog')).toBeNull();
    });

    it('keeps only failed bulk targets selected so retry does not grade completed targets again', async () => {
      m.bulkMutateAsync
        .mockResolvedValueOnce({ graded: [other], conflicts: [], missing: [], failed: [SPEND_ID] })
        .mockResolvedValueOnce({ graded: [spend], conflicts: [], missing: [], failed: [] });
      renderTab();
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${SPEND_ID}`)).getByRole('checkbox'));
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${OTHER_ID}`)).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
      const dialog = await screen.findByTestId('shadow-detection-bulk-verdict-dialog');
      fireEvent.keyDown(document.body, { key: '1' });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-confirm-btn'));

      await waitFor(() => expect(screen.queryByTestId('shadow-detection-bulk-verdict-dialog')).toBeNull());
      expect(screen.getByTestId('shadow-detection-bulk-notice').textContent).toContain(
        'Refresh and review them before retrying'
      );
      expect(screen.getByTestId('admin-bulk-action-bar').textContent).toContain('1 selected');
      fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
      const retry = await screen.findByTestId('shadow-detection-bulk-verdict-dialog');
      fireEvent.keyDown(document.body, { key: '1' });
      fireEvent.click(within(retry).getByTestId('shadow-detection-bulk-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(retry).getByTestId('shadow-detection-bulk-verdict-dialog-confirm-btn'));

      await waitFor(() =>
        expect(m.bulkMutateAsync).toHaveBeenLastCalledWith({
          items: [{ id: SPEND_ID, expectedRevision: spend.revision }],
          verdict: 'confirmed_abuse',
          reason: 'Reviewed account activity',
        })
      );
    });

    it('saves and moves to the next row in the displayed sort order', async () => {
      m.useShadowDetections.mockReturnValue(
        queryResult(
          list({
            data: [
              { ...burst, detectedAt: '2026-10-03T00:00:00.000Z' },
              { ...spend, detectedAt: '2026-10-02T00:00:00.000Z' },
              { ...other, detectedAt: '2026-10-01T00:00:00.000Z' },
            ],
          })
        )
      );
      m.mutateAsync.mockResolvedValueOnce({ status: 'recorded', item: other });
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-sort'));
      fireEvent.click(screen.getByTestId('shadow-detection-sort-oldest'));
      expect(screen.getByTestId('shadow-detection-sort')).toHaveTextContent('Sort: Oldest detected');
      expect(screen.getAllByTestId(/^shadow-detection-row-/).map(row => row.dataset.testid)).toEqual([
        `shadow-detection-row-${OTHER_ID}`,
        `shadow-detection-row-${SPEND_ID}`,
        `shadow-detection-row-${DETECTION_ID}`,
      ]);
      const dialog = await openDialog(OTHER_ID);
      fireEvent.keyDown(document.body, { key: '3' });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-secondary-btn'));

      await waitFor(() =>
        expect(within(screen.getByTestId('shadow-detection-verdict-dialog')).getByText(spend.summary)).toBeTruthy()
      );
    });

    it('labels the visible and total account-group counts on each page', () => {
      m.useShadowDetections.mockReturnValue(
        queryResult(
          list({
            data: Array.from({ length: 30 }, (_, index) =>
              detection({ id: index.toString(16).padStart(24, '0'), userIds: [ACTOR] })
            ),
          })
        )
      );
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));
      expect(screen.getByTestId(`admin-table-group-${ACTOR}`).textContent).toContain(
        '25 of 30 detections on this page'
      );
      fireEvent.click(screen.getByTestId('admin-table-next-btn'));
      expect(screen.getByTestId(`admin-table-group-${ACTOR}`).textContent).toContain('5 of 30 detections on this page');
    });

    it('marks an account header with its spend since the earliest detection', async () => {
      m.useShadowDetections.mockReturnValue(
        queryResult({
          ...triageListWithActor('active'),
          spendingNow: [
            { detectionId: DETECTION_ID, userId: ACTOR, credits: 1623, organizationCredits: 1623 },
            { detectionId: SPEND_ID, userId: ACTOR, credits: 40, organizationCredits: 40 },
          ],
        })
      );
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));

      fireEvent.mouseOver(screen.getByTestId(`shadow-detection-group-account-${ACTOR}-spend-spending-now`));
      expect((await screen.findByRole('tooltip')).textContent).toBe(
        'This account used 1,623 credits after its first unreviewed detection. An organization paid for all of it.'
      );
    });

    it('says an account header total may be higher when the list was cut', async () => {
      m.useShadowDetections.mockReturnValue(
        queryResult({
          ...triageListWithActor('active'),
          truncated: true,
          spendingNow: [{ detectionId: DETECTION_ID, userId: ACTOR, credits: 40, organizationCredits: 0 }],
        })
      );
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));

      fireEvent.mouseOver(screen.getByTestId(`shadow-detection-group-account-${ACTOR}-spend-spending-now`));
      expect((await screen.findByRole('tooltip')).textContent).toBe(
        'This account used 40 credits after its first unreviewed detection. The total may be higher: some detections may be hidden by the filters or the list limit.'
      );
    });

    it("groups an account's detections together under its account line", () => {
      renderTab();
      fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));

      const group = screen.getByTestId(`admin-table-group-${ACTOR}`);
      expect(within(group).getByTestId(`shadow-detection-group-account-${ACTOR}-status`).textContent).toBe('Suspended');
      expect(within(group).getByText('2 detections')).toBeTruthy();
      const rowIds = screen.getAllByTestId(/^shadow-detection-row-/).map(row => row.dataset.testid);
      expect(rowIds).toEqual([
        `shadow-detection-row-${DETECTION_ID}`,
        `shadow-detection-row-${SPEND_ID}`,
        `shadow-detection-row-${OTHER_ID}`,
      ]);
    });
  });
});

describe('ShadowDetectionsTab explanations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    m.search = {};
    m.verdictError = null;
    m.useShadowDetections.mockReturnValue(queryResult(list()));
  });

  it('shows the first steps until dismissed, and remembers that', () => {
    const { unmount } = renderTab();
    expect(screen.getByTestId('shadow-detection-intro')).toHaveTextContent('A verdict alone changes nothing');

    fireEvent.click(screen.getByTestId('shadow-detection-intro-dismiss-btn'));
    expect(screen.queryByTestId('shadow-detection-intro')).toBeNull();
    expect(window.localStorage.getItem(DETECTIONS_INTRO_DISMISSED_KEY)).toBe('true');
    unmount();

    renderTab();
    expect(screen.queryByTestId('shadow-detection-intro')).toBeNull();
  });

  it.each(['shadow-detection-guide-btn', 'shadow-detection-intro-guide-btn'])('opens the full guide from %s', id => {
    renderTab();
    fireEvent.click(screen.getByTestId(id));
    const guide = screen.getByTestId('shadow-detection-guide');
    expect(guide).toHaveTextContent('shadow mode');
    expect(guide).toHaveTextContent('A verdict never does. Suspending does.');
    expect(guide).toHaveTextContent('a watch does not turn on alerts or enforcement');
    expect(guide).toHaveTextContent('needs 50 clear verdicts, at least 95% right');
    expect(guide).toHaveTextContent('Temporary limits need 20, at least 90% right');
  });

  it('defines the terms on the summary', () => {
    renderAccuracy();
    for (const term of [
      'policy',
      'recorded',
      'automated',
      'graded',
      'precision',
      'falsePositives',
      'enforceBar',
      'reversibleTierBar',
    ]) {
      expect(screen.getAllByTestId(`shadow-detection-help-${term}`).length).toBeGreaterThan(0);
    }
  });

  it('defines the Suggested response term in the details', () => {
    renderTab();
    openDetails();
    expect(screen.getByTestId('shadow-detection-help-would')).toBeTruthy();
  });

  it.each(['completionSequence', 'completionSynchrony'] as const)(
    'counts verdicts on %s records in Graded and Precision',
    detector => {
      m.useShadowDetections.mockReturnValue(
        queryResult(
          list({
            data: [],
            summary: [
              summaryRow({
                detector,
                recorded: 3,
                confirmedAbuse: 2,
                legitimateHuman: 0,
                legitimateAutomation: 0,
                insufficientEvidence: 0,
              }),
            ],
          })
        )
      );
      renderAccuracy();
      const summary = screen.getByTestId(`shadow-detection-summary-${detector}-v1`);
      expect(within(summary).getByTestId(`shadow-detection-summary-${detector}-v1-graded`)).toHaveTextContent('2');
      expect(summary).toHaveTextContent('1 waiting');
      expect(summary).not.toHaveTextContent('logged only');
      expect(within(summary).getByTestId(`shadow-detection-summary-${detector}-v1-precision`)).toHaveTextContent(
        '100%'
      );
    }
  );

  it.each(['completionSequence', 'completionSynchrony'] as const)(
    'shows %s as review only instead of progress toward enforcement',
    detector => {
      m.useShadowDetections.mockReturnValue(
        queryResult(
          list({
            data: [],
            summary: [
              summaryRow({
                detector,
                recorded: 2,
                confirmedAbuse: 0,
                legitimateHuman: 0,
                legitimateAutomation: 0,
                insufficientEvidence: 0,
              }),
            ],
          })
        )
      );
      renderAccuracy();
      const summary = screen.getByTestId(`shadow-detection-summary-${detector}-v1`);
      const status = within(summary).getByTestId(`shadow-detection-summary-${detector}-v1-enforce-bar`);
      expect(status).toHaveTextContent('Review only');
      expect(status).toHaveAttribute('data-status', 'review_only');
      expect(summary).toHaveTextContent('This detector can never act on its own');
      expect(within(summary).queryByRole('progressbar')).toBeNull();
      expect(summary).not.toHaveTextContent('more verdicts needed');
      expect(within(summary).queryByTestId(`shadow-detection-summary-${detector}-v1-reversible-bar`)).toBeNull();
    }
  );

  it('shows conclusive verdicts toward the enforce bar', () => {
    renderAccuracy();
    // 12 conclusive of the 50 needed.
    const bar = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-enforce-bar');
    expect(bar.textContent).toBe('12 / 50');
    expect(bar.getAttribute('data-status')).toBe('collecting');
    expect(screen.getByText('38 more verdicts needed')).toBeTruthy();
  });

  it('marks a detector that cleared the bar as ready', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(list({ summary: [summaryRow({ confirmedAbuse: 60, legitimateHuman: 1, legitimateAutomation: 0 })] }))
    );
    renderAccuracy();
    const bar = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-enforce-bar');
    expect(bar.textContent).toBe('50 / 50');
    expect(bar.getAttribute('data-status')).toBe('ready');
  });

  it('shows conclusive verdicts toward the lower reversible-tier bar', () => {
    renderAccuracy();
    // The same 12 conclusive verdicts, of the 20 the reversible tiers need.
    const bar = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-reversible-bar');
    expect(bar.textContent).toBe('12 / 20');
    expect(bar.getAttribute('data-status')).toBe('collecting');
    expect(screen.getByText('8 more verdicts needed')).toBeTruthy();
  });

  it('marks the reversible tiers ready while Contain is still collecting', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(list({ summary: [summaryRow({ confirmedAbuse: 19, legitimateHuman: 1, legitimateAutomation: 0 })] }))
    );
    renderAccuracy();
    const reversible = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-reversible-bar');
    expect(reversible.textContent).toBe('20 / 20');
    expect(reversible.getAttribute('data-status')).toBe('ready');
    expect(screen.getByText('Bar met')).toBeTruthy();
    const contain = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-enforce-bar');
    expect(contain.getAttribute('data-status')).toBe('collecting');
  });

  it('flags the reversible tiers below their precision floor', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(list({ summary: [summaryRow({ confirmedAbuse: 17, legitimateHuman: 3, legitimateAutomation: 0 })] }))
    );
    renderAccuracy();
    const reversible = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1-reversible-bar');
    expect(reversible.getAttribute('data-status')).toBe('below_bar');
    expect(screen.getByText('Too many wrong flags')).toBeTruthy();
  });

  it('guides each verdict and points to the user page for acting on abuse', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(list({ data: [detection({ userIds: ['bbbbbbbbbbbbbbbbbbbbbbbb'] })] }))
    );
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    expect(screen.getByTestId('shadow-detection-verdict-guide-insufficient_evidence').textContent).toContain(
      'two signups from one home IP'
    );
    expect(screen.getByTestId('shadow-detection-next-step-link').getAttribute('href')).toBe(
      '/admin/users/bbbbbbbbbbbbbbbbbbbbbbbb'
    );
  });

  it('sends a reviewer to each account page when the detection names several', () => {
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    expect(screen.getByTestId('shadow-detection-next-step').textContent).toContain(
      'Suspend each account from its user page'
    );
    expect(screen.queryByTestId('shadow-detection-next-step-link')).toBeNull();
  });
});

describe('ShadowDetectionsTab case brief', () => {
  const FIRST = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const SECOND = 'cccccccccccccccccccccccc';
  const shape = {
    randomPlusTag: true,
    dottedGmail: false,
    disposableDomain: false,
    aliasDomain: false,
    generatedLocalPart: false,
    keyboardMashUsername: false,
  };
  const caseAccount = (userId: string, email: string, spent30d: number) => ({
    userId,
    status: 'active' as const,
    maskedEmail: `${email.slice(0, 2)}***@example.test`,
    username: email.split('@')[0],
    signedUpAt: '2026-10-30T09:00:00.000Z',
    spent30d,
    grantCredits: 2000,
    balance: 0,
    activeApiKeys: 1,
    shape,
  });
  const abuseBrief = {
    conclusion: 'likely_abuse' as const,
    headline: '2 accounts on one device; random plus-tag on 2 accounts',
    reasons: [
      { key: 'shared_device' as const, text: '2 accounts signed in from the same device' },
      { key: 'random_plus_tags' as const, text: 'Random plus-tag on 2 accounts' },
    ],
    members: [
      { userId: FIRST, role: 'named' as const, gapMinutes: 2, sharesDevice: true },
      { userId: SECOND, role: 'named' as const, gapMinutes: 2, sharesDevice: true },
    ],
    recommendedVerdict: 'confirmed_abuse' as const,
    recommendedAction: { kind: 'suspend' as const, userIds: [FIRST, SECOND] },
    excludedFromAction: [],
  };
  const withBrief = (brief: ShadowDetectionListResponse['briefs'][number]['brief']) =>
    list({
      caseAccounts: [
        caseAccount(FIRST, 'first+k3x9qz7w2m@example.test', 0),
        caseAccount(SECOND, 'second@example.test', 1831),
      ],
      briefs: [{ detectionId: DETECTION_ID, brief }],
    });

  beforeEach(() => {
    vi.clearAllMocks();
    m.bulkPending = false;
    m.bulkDetectionGrade = undefined;
    m.search = {};
    m.currentUser = { isAdmin: true };
    m.advisory = { data: undefined };
    m.assessments = [];
  });

  it('shows the conclusion and one-line brief and next step on the row', () => {
    m.useShadowDetections.mockReturnValue(queryResult(withBrief(abuseBrief)));
    renderTab();
    expect(screen.getByTestId(`detection-case-brief-chip-${DETECTION_ID}`).textContent).toBe('Likely abuse');
    expect(screen.getByTestId(`shadow-detection-reason-${DETECTION_ID}`).textContent).toContain(
      '2 accounts on one device; random plus-tag on 2 accounts'
    );
    expect(screen.getByTestId(`shadow-detection-reason-${DETECTION_ID}`)).toHaveTextContent('Suggested: suspend');
  });

  it('keeps the detector summary on the row of a lone account, whose headline says nothing about it', () => {
    const lone = {
      ...abuseBrief,
      headline: 'One account; needs a look',
      reasons: [{ key: 'single_account' as const, text: 'Only one account in this case' }],
      members: [abuseBrief.members[0]],
    };
    m.useShadowDetections.mockReturnValue(queryResult(withBrief(lone)));
    renderTab();
    const reason = screen.getByTestId(`shadow-detection-reason-${DETECTION_ID}`);
    expect(reason).toHaveTextContent('3 signups from one IP in 180 minutes');
    expect(reason).not.toHaveTextContent('One account; needs a look');
  });

  it('suggests no next step on a row that already has a verdict', () => {
    m.search = { detectionVerdict: 'all' };
    m.useShadowDetections.mockReturnValue(
      queryResult({ ...withBrief(abuseBrief), data: [detection({ verdict: 'legitimate_human' })] })
    );
    renderTab();
    expect(screen.getByTestId(`detection-case-brief-chip-${DETECTION_ID}`)).toBeTruthy();
    expect(screen.getByTestId(`shadow-detection-reason-${DETECTION_ID}`)).not.toHaveTextContent('Suggested:');
  });

  it('opens the dialog with the brief on top, no verdict picked and an empty reason', async () => {
    m.useShadowDetections.mockReturnValue(queryResult(withBrief(abuseBrief)));
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
    const brief = within(dialog).getByTestId('detection-case-brief');
    expect(
      brief.compareDocumentPosition(within(dialog).getByTestId('shadow-detection-dialog-current-verdict')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(within(brief).getByTestId('detection-case-brief-recommendation').textContent).toBe(
      'Recommended: Confirmed abuse -> suspend 2 accounts'
    );
    for (const option of ['confirmed_abuse', 'legitimate_human', 'legitimate_automation', 'insufficient_evidence']) {
      expect(within(dialog).getByTestId(`shadow-detection-verdict-option-${option}`)).not.toBeChecked();
    }
    expect(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input')).toHaveValue('');
    expect(within(dialog).getByTestId('shadow-detection-verdict-dialog-hint').textContent).toContain('Pick a verdict');
    expect(within(dialog).queryByTestId('shadow-detection-next-step')).toBeNull();
    const chip = within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0');
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-helper').textContent).toMatch(
      /^Recorded in the audit log as "[^"]+"\.$/
    );
  });

  it('tells the admin how to proceed when the brief suggests no verdict', async () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        withBrief({
          conclusion: 'needs_review',
          headline: 'Network match only, no shared device',
          reasons: [{ key: 'ip_only_match', text: 'Linked by network only, with no shared device' }],
          members: abuseBrief.members.map(member => ({ ...member, sharesDevice: false })),
          recommendedVerdict: null,
          recommendedAction: { kind: 'none' },
        })
      )
    );
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
    expect(within(dialog).getByTestId('detection-case-brief-recommendation').textContent).toBe(
      'Recommended: review the accounts below before grading'
    );
  });

  const openWithoutBriefs = async () => {
    m.useShadowDetections.mockReturnValue(queryResult(list()));
    const { rerender } = renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
    const briefsArrive = () => {
      m.useShadowDetections.mockReturnValue(queryResult(withBrief(abuseBrief)));
      rerender(
        <CssVarsProvider theme={appTheme}>
          <ShadowDetectionsTab />
        </CssVarsProvider>
      );
    };
    return { dialog, briefsArrive };
  };

  it('seeds nothing from a brief that arrives after the dialog opened', async () => {
    const { briefsArrive } = await openWithoutBriefs();
    briefsArrive();
    const dialog = screen.getByTestId('shadow-detection-verdict-dialog');
    expect(within(dialog).getByTestId('detection-case-brief')).toBeTruthy();
    expect(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).not.toBeChecked();
    expect(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input')).toHaveValue('');
  });

  describe('acting on the recommendation', () => {
    const openDialog = async (data: ShadowDetectionListResponse) => {
      m.useShadowDetections.mockReturnValue(queryResult(data));
      renderTab();
      showCaseDetections();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      return screen.findByTestId('shadow-detection-verdict-dialog');
    };

    const gradedBy = () => m.bulkDialogProps.mock.calls.at(-1)?.[0]?.detectionGrade;

    it('hands the detection to the bulk suspend to grade, and records no verdict itself', async () => {
      m.bulkDetectionGrade = { graded: 1, notGraded: 0 };
      const dialog = await openDialog(withBrief(abuseBrief));
      const action = within(dialog).getByTestId('detection-case-brief-action-btn');
      expect(action.textContent).toBe('Confirm abuse and suspend 2 accounts');
      fireEvent.click(action);
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(gradedBy()).toEqual({ items: [{ id: DETECTION_ID, expectedRevision: 4 }] });
      await waitFor(() => expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull());
      expect(m.mutateAsync).not.toHaveBeenCalled();
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    it('hands the detection over even when the admin picked another verdict in the dialog', async () => {
      m.bulkDetectionGrade = { graded: 1, notGraded: 0 };
      const dialog = await openDialog(withBrief(abuseBrief));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-insufficient_evidence'));
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(gradedBy()).toEqual({ items: [{ id: DETECTION_ID, expectedRevision: 4 }] });
      await waitFor(() => expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull());
    });

    it('hands the related unreviewed detections over too when that box is ticked', async () => {
      const RELATED_ID = 'eeeeeeeeeeeeeeeeeeeeeeee';
      m.bulkDetectionGrade = { graded: 2, notGraded: 0 };
      const dialog = await openDialog({
        ...withBrief(abuseBrief),
        data: [
          detection({ userIds: [FIRST] }),
          detection({ id: RELATED_ID, revision: 2, userIds: [FIRST], summary: 'Same account, later window' }),
        ],
      });
      expect(within(dialog).getByTestId('shadow-detection-apply-related-checkbox')).toBeChecked();
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(gradedBy()).toEqual({
        items: [
          { id: DETECTION_ID, expectedRevision: 4 },
          { id: RELATED_ID, expectedRevision: 2 },
        ],
      });
      await waitFor(() => expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull());
      expect(m.mutateAsync).not.toHaveBeenCalled();
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    describe("a campaign's direct members", () => {
      const MEMBER_ID = 'eeeeeeeeeeeeeeeeeeeeeeee';
      const SIBLING_ID = '111111111111111111111111';
      // A direct member the brief does not recommend acting on.
      const THIRD = '222222222222222222222222';
      const campaignBrief = () => ({
        ...withBrief(abuseBrief),
        data: [
          detection({
            detector: 'accountCampaign',
            userIds: [FIRST, SECOND, THIRD],
            group: campaignGroupOf([FIRST, SECOND, THIRD]),
          }),
          detection({ id: MEMBER_ID, revision: 2, userIds: [FIRST] }),
          detection({ id: SIBLING_ID, revision: 3, userIds: [THIRD] }),
        ],
      });

      it('hands over only the members the brief acts on, offering no cascade box before a verdict is picked', async () => {
        m.bulkDetectionGrade = { graded: 2, notGraded: 0 };
        const dialog = await openDialog(campaignBrief());
        expect(within(dialog).queryByTestId('shadow-detection-apply-campaign-checkbox')).toBeNull();
        expect(within(dialog).getByTestId('shadow-detection-brief-cascade-note').textContent).toContain(
          'also grades the 1 detection of the members it acts on'
        );
        fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
        fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
        expect(gradedBy()).toEqual({
          items: [
            { id: DETECTION_ID, expectedRevision: 4 },
            { id: MEMBER_ID, expectedRevision: 2 },
          ],
        });
      });

      it('ticks the box once a verdict is picked', async () => {
        const dialog = await openDialog(campaignBrief());
        fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_automation'));
        fireEvent.click(
          within(screen.getByTestId('shadow-detection-verdict-dialog')).getByTestId(
            'shadow-detection-verdict-option-confirmed_abuse'
          )
        );
        const open = screen.getByTestId('shadow-detection-verdict-dialog');
        expect(within(open).getByTestId('shadow-detection-apply-campaign-checkbox')).toBeChecked();
        expect(within(open).queryByTestId('shadow-detection-brief-cascade-note')).toBeNull();
      });

      it('leaves the members out of the brief action once the box is unticked, and drops the note', async () => {
        m.bulkDetectionGrade = { graded: 1, notGraded: 0 };
        const dialog = await openDialog(campaignBrief());
        fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
        const open = screen.getByTestId('shadow-detection-verdict-dialog');
        fireEvent.click(within(open).getByTestId('shadow-detection-apply-campaign-checkbox'));
        expect(within(open).queryByTestId('shadow-detection-brief-cascade-note')).toBeNull();
        fireEvent.click(within(open).getByTestId('detection-case-brief-action-btn'));
        fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
        expect(gradedBy()).toEqual({ items: [{ id: DETECTION_ID, expectedRevision: 4 }] });
      });

      it('shows the note again when the box was re-ticked and the verdict then moved off confirmed abuse', async () => {
        const dialog = await openDialog(campaignBrief());
        fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
        const open = screen.getByTestId('shadow-detection-verdict-dialog');
        fireEvent.click(within(open).getByTestId('shadow-detection-apply-campaign-checkbox'));
        fireEvent.click(within(open).getByTestId('shadow-detection-apply-campaign-checkbox'));
        fireEvent.click(within(open).getByTestId('shadow-detection-verdict-option-legitimate_human'));
        expect(within(open).queryByTestId('shadow-detection-apply-campaign-checkbox')).toBeNull();
        expect(within(open).getByTestId('shadow-detection-brief-cascade-note')).toBeTruthy();
      });

      it('does not offer a member the brief left alone in the follow-up Record', async () => {
        m.bulkDetectionGrade = { graded: 1, notGraded: 1 };
        m.bulkMutateAsync.mockResolvedValue({ graded: [], conflicts: [], missing: [], failed: [] });
        const dialog = await openDialog(campaignBrief());
        fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
        fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
        const open = screen.getByTestId('shadow-detection-verdict-dialog');
        await within(open).findByText(/1 detection was not graded confirmed abuse/);
        expect(within(open).getByTestId('shadow-detection-apply-campaign-checkbox')).toBeChecked();
        expect(within(open).getByText(/the 1 open detection of this campaign's direct members$/)).toBeTruthy();
        fireEvent.click(within(open).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
        await waitFor(() =>
          expect(m.bulkMutateAsync).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [
                { id: DETECTION_ID, expectedRevision: 4 },
                { id: MEMBER_ID, expectedRevision: 2 },
              ],
              verdict: 'confirmed_abuse',
            })
          )
        );
      });

      it('grades the members it acts on even when another verdict is picked', async () => {
        m.bulkDetectionGrade = { graded: 2, notGraded: 0 };
        const dialog = await openDialog(campaignBrief());
        fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human'));
        // Grading against the brief clears its reason, which remounts the dialog form.
        const current = await screen.findByTestId('shadow-detection-verdict-dialog');
        fireEvent.click(within(current).getByTestId('detection-case-brief-action-btn'));
        fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
        expect(gradedBy()).toEqual({
          items: [
            { id: DETECTION_ID, expectedRevision: 4 },
            { id: MEMBER_ID, expectedRevision: 2 },
          ],
        });
      });
    });

    it('hands over only the related detections when this one is already confirmed as abuse', async () => {
      const RELATED_ID = 'eeeeeeeeeeeeeeeeeeeeeeee';
      const dialog = await openDialog({
        ...withBrief(abuseBrief),
        data: [
          detection({ userIds: [FIRST], verdict: 'confirmed_abuse' }),
          detection({ id: RELATED_ID, revision: 2, userIds: [FIRST], summary: 'Same account, later window' }),
        ],
      });
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(gradedBy()).toEqual({ items: [{ id: RELATED_ID, expectedRevision: 2 }] });
    });

    it('grades nothing for a detection already confirmed as abuse', async () => {
      const dialog = await openDialog({
        ...withBrief(abuseBrief),
        data: [detection({ verdict: 'confirmed_abuse' })],
      });
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(gradedBy()).toBeUndefined();
      await waitFor(() => expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull());
      expect(m.mutateAsync).not.toHaveBeenCalled();
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    it('keeps the dialog open to grade by hand when the accounts changed but a detection was not graded', async () => {
      m.bulkDetectionGrade = { graded: 0, notGraded: 1 };
      const dialog = await openDialog(withBrief(abuseBrief));
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      const open = screen.getByTestId('shadow-detection-verdict-dialog');
      expect(
        await within(open).findByText(
          'The accounts were updated, but 1 detection was not graded confirmed abuse. Record the verdict here.'
        )
      ).toBeTruthy();
      expect(within(open).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).toBeChecked();
      expect(m.mutateAsync).not.toHaveBeenCalled();
    });

    it("seeds the action's reason so the preselected verdict can be recorded straight away", async () => {
      m.bulkDetectionGrade = { graded: 0, notGraded: 1 };
      const dialog = await openDialog(withBrief(abuseBrief));
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      const open = screen.getByTestId('shadow-detection-verdict-dialog');
      await within(open).findByText(/not graded confirmed abuse/);
      const reason = caseBriefReason(abuseBrief).note;
      expect(within(open).getByTestId('shadow-detection-verdict-dialog-reason-input')).toHaveValue(reason);
      const confirm = within(open).getByTestId('shadow-detection-verdict-dialog-confirm-btn');
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);
      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'confirmed_abuse', reason }))
      );
    });

    it('counts every detection as not graded when the grading step failed on the server', async () => {
      const RELATED_ID = 'eeeeeeeeeeeeeeeeeeeeeeee';
      m.bulkDetectionGrade = { graded: 0, notGraded: 2, failed: true };
      const dialog = await openDialog({
        ...withBrief(abuseBrief),
        data: [
          detection({ userIds: [FIRST] }),
          detection({ id: RELATED_ID, revision: 2, userIds: [FIRST], summary: 'Same account, later window' }),
        ],
      });
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(
        await within(screen.getByTestId('shadow-detection-verdict-dialog')).findByText(
          /The accounts were updated, but 2 detections were not graded confirmed abuse/
        )
      ).toBeTruthy();
    });

    it('says no detection was graded when no account was changed', async () => {
      const dialog = await openDialog(withBrief(abuseBrief));
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(
        await within(screen.getByTestId('shadow-detection-verdict-dialog')).findByText(
          'No account was changed, so no detection was graded.'
        )
      ).toBeTruthy();
    });

    it('records no verdict and closes when the bulk write goes to approval', async () => {
      m.bulkPending = true;
      const dialog = await openDialog(withBrief(abuseBrief));
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      expect(gradedBy()).toEqual({ items: [{ id: DETECTION_ID, expectedRevision: 4 }] });
      await waitFor(() => expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull());
      expect(m.mutateAsync).not.toHaveBeenCalled();
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    it('offers Contain with the domain for a block-domain recommendation', async () => {
      const dialog = await openDialog(
        withBrief({
          ...abuseBrief,
          recommendedAction: { kind: 'block_domain', domain: 'throwaway.example.test', userIds: [FIRST, SECOND] },
        })
      );
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      expect(within(dialog).getByTestId('detection-case-brief-action-btn').textContent).toBe(
        'Confirm abuse, block throwaway.example.test and contain 2 accounts'
      );
      expect(screen.getByTestId('bulk-dialog-stub-contain')).toBeTruthy();
    });

    it('offers no action when the brief recommends none', async () => {
      const dialog = await openDialog(withBrief({ ...abuseBrief, recommendedAction: { kind: 'none' } }));
      expect(within(dialog).queryByTestId('detection-case-brief-action-btn')).toBeNull();
    });
  });

  describe('typed reasons across rows and verdicts', () => {
    const NEXT_ID = 'dddddddddddddddddddddddd';
    const NEXT_SUMMARY = '4 signups from one IP in 60 minutes';
    const nextAbuseBrief = {
      ...abuseBrief,
      reasons: [{ key: 'shared_device' as const, text: '3 accounts signed in from the same device' }],
    };
    const openFirstOfTwo = async (nextBrief: ShadowDetectionListResponse['briefs'][number]['brief']) => {
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: detection({ verdict: 'confirmed_abuse' }) });
      m.useShadowDetections.mockReturnValue(
        queryResult({
          ...withBrief(abuseBrief),
          data: [detection(), detection({ id: NEXT_ID, summary: NEXT_SUMMARY })],
          briefs: [
            { detectionId: DETECTION_ID, brief: abuseBrief },
            { detectionId: NEXT_ID, brief: nextBrief },
          ],
        })
      );
      renderTab();
      showCaseDetections();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      return screen.findByTestId('shadow-detection-verdict-dialog');
    };
    const saveAndNext = async (dialog: HTMLElement) => {
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-secondary-btn'));
      await waitFor(() => expect(m.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ id: DETECTION_ID })));
      const next = await screen.findByTestId('shadow-detection-verdict-dialog');
      await waitFor(() => expect(within(next).getByText(NEXT_SUMMARY)).toBeTruthy());
      return next;
    };
    const reasonInput = (dialog: HTMLElement) =>
      within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input');

    it('keeps a typed reason on Save and next, even when the next row has a brief', async () => {
      const dialog = await openFirstOfTwo(nextAbuseBrief);
      fireEvent.change(reasonInput(dialog), { target: { value: 'Looked at the accounts myself' } });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      const next = await saveAndNext(dialog);
      expect(reasonInput(next)).toHaveValue('Looked at the accounts myself');
      expect(within(next).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).not.toBeChecked();
    });

    it("does not carry a brief action's reason to the next row", async () => {
      m.bulkDetectionGrade = { graded: 0, notGraded: 1 };
      const dialog = await openFirstOfTwo(nextAbuseBrief);
      fireEvent.click(within(dialog).getByTestId('detection-case-brief-action-btn'));
      fireEvent.click(screen.getByTestId('bulk-dialog-stub-suspend'));
      const seeded = screen.getByTestId('shadow-detection-verdict-dialog');
      await within(seeded).findByText(/not graded confirmed abuse/);
      expect(reasonInput(seeded)).toHaveValue(caseBriefReason(abuseBrief).note);
      const next = await saveAndNext(seeded);
      expect(m.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ id: DETECTION_ID, reason: caseBriefReason(abuseBrief).note })
      );
      expect(reasonInput(next)).toHaveValue('');
      expect(within(next).getByTestId('shadow-detection-verdict-option-confirmed_abuse')).not.toBeChecked();
    });

    it('leaves a typed reason alone when the admin grades against the brief', async () => {
      m.useShadowDetections.mockReturnValue(queryResult(withBrief(abuseBrief)));
      renderTab();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.change(reasonInput(dialog), { target: { value: 'Known research team' } });
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human'));
      expect(reasonInput(dialog)).toHaveValue('Known research team');
      expect(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human')).toBeChecked();
    });
  });

  it('falls back to the detector summary alone when the list has no briefs', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list()));
    renderTab();
    expect(screen.queryByTestId(`detection-case-brief-chip-${DETECTION_ID}`)).toBeNull();
    expect(screen.getByText('3 signups from one IP in 180 minutes')).toBeTruthy();
  });
});

describe('ShadowDetectionsTab why explanations', () => {
  const REVIEWER_ID = 'dddddddddddddddddddddddd';
  const graded = (source: 'review' | 'suspension') =>
    detection({
      verdict: 'confirmed_abuse',
      verdicts: [
        {
          verdict: 'insufficient_evidence',
          reason: 'Earlier look',
          reviewerId: REVIEWER_ID,
          reviewedAt: '2026-10-30T12:00:00.000Z',
        },
        {
          verdict: 'confirmed_abuse',
          reason: 'Signup farm',
          reviewerId: REVIEWER_ID,
          reviewedAt: '2026-10-31T09:00:00.000Z',
          source,
        },
      ],
    });

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    m.search = {};
    m.verdictError = null;
  });

  it('names the signal that crossed its rule and keeps the rest as context', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              signals: [
                { key: 'ipSignups', label: 'Self-serve signups from this IP', observed: 3, threshold: 2 },
                { key: 'asnSignups', label: 'Signups from this network', observed: 3, threshold: 10 },
                { key: 'hostingNetwork', label: 'Hosting network', observed: 1, threshold: null },
              ],
            }),
          ],
        })
      )
    );
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    expect(screen.getByTestId('shadow-detection-trigger-ipSignups').textContent).toBe(
      'Self-serve signups from this IP: 3 within 180 minutes (rule: more than 2)'
    );
    expect(screen.queryByTestId('shadow-detection-trigger-asnSignups')).toBeNull();
    const context = screen.getByTestId('shadow-detection-signal-context').textContent;
    expect(context).toContain('Signups from this network: 3 (threshold 10)');
    expect(context).toContain('Hosting network: 1');
  });

  it('falls back to the summary when no signal has a known rule', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list()));
    renderTab();
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    expect(screen.getByTestId('shadow-detection-trigger').textContent).toContain(
      'Flagged: 3 signups from one IP in 180 minutes'
    );
  });

  it('attributes a manual verdict to its reviewer in the row, the dialog and the history', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(list({ data: [graded('review')], reviewers: [{ userId: REVIEWER_ID, name: 'Test Admin' }] }))
    );
    renderTab();
    expect(screen.getByTestId(`shadow-detection-verdict-by-${DETECTION_ID}`).textContent).toBe('By Test Admin');
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const attribution = screen.getByTestId('shadow-detection-dialog-verdict-attribution').textContent;
    expect(attribution).toContain('By Test Admin on');
    expect(attribution).toContain('Signup farm');
    expect(screen.getAllByTestId('shadow-detection-history-source').map(node => node.textContent)).toEqual([
      'By Test Admin',
      'By Test Admin',
    ]);
  });

  it('attributes equal-timestamp verdicts to the last appended reviewer and reason', () => {
    const latestReviewer = 'eeeeeeeeeeeeeeeeeeeeeeee';
    m.useShadowDetections.mockReturnValue(
      queryResult(
        list({
          data: [
            detection({
              verdict: 'confirmed_abuse',
              verdicts: [
                {
                  verdict: 'insufficient_evidence',
                  reason: 'Earlier review',
                  reviewerId: REVIEWER_ID,
                  reviewedAt: '2026-10-31T09:00:00.000Z',
                },
                {
                  verdict: 'confirmed_abuse',
                  reason: 'Latest review',
                  reviewerId: latestReviewer,
                  reviewedAt: '2026-10-31T09:00:00.000Z',
                },
              ],
            }),
          ],
          reviewers: [
            { userId: REVIEWER_ID, name: 'Earlier Admin' },
            { userId: latestReviewer, name: 'Latest Admin' },
          ],
        })
      )
    );
    renderTab();
    expect(screen.getByTestId(`shadow-detection-verdict-by-${DETECTION_ID}`)).toHaveTextContent('By Latest Admin');
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const attribution = screen.getByTestId('shadow-detection-dialog-verdict-attribution');
    expect(attribution).toHaveTextContent('By Latest Admin');
    expect(attribution).toHaveTextContent('Latest review');
    expect(attribution).not.toHaveTextContent('Earlier review');
    const history = screen.getByTestId('shadow-detection-history');
    expect(
      within(history)
        .getAllByTestId('shadow-detection-history-source')
        .map(entry => entry.textContent)
    ).toEqual(['By Latest Admin', 'By Earlier Admin']);
  });

  it('marks a verdict recorded by a suspension as automatic', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(list({ data: [graded('suspension')], reviewers: [{ userId: REVIEWER_ID, name: null }] }))
    );
    renderTab();
    expect(screen.getByTestId(`shadow-detection-verdict-by-${DETECTION_ID}`).textContent).toBe('Automatic');
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    expect(screen.getByTestId('shadow-detection-dialog-verdict-attribution').textContent).toContain(
      `Automatic: account suspended by reviewer ${REVIEWER_ID} on`
    );
  });

  it('shows no attribution on an unreviewed detection', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list()));
    renderTab();
    expect(screen.queryByTestId(`shadow-detection-verdict-by-${DETECTION_ID}`)).toBeNull();
  });
});

describe('ShadowDetectionsTab bulk selection and automation verdicts', () => {
  const OTHER_ID = 'eeeeeeeeeeeeeeeeeeeeeeee';
  const automated = detection({
    verdict: 'insufficient_evidence',
    verdicts: [
      {
        verdict: 'insufficient_evidence',
        reason: 'No suspension, reinstatement or other detector within 7 days, and no abuse in the latest assessment',
        reviewerId: 'automation',
        reviewedAt: '2026-11-08T09:00:00.000Z',
        source: 'automation',
      },
    ],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    m.search = {};
    m.verdictError = null;
    m.currentUser = { isAdmin: true };
    m.realWatch = false;
    m.useShadowDetections.mockReturnValue(queryResult(list()));
  });

  it('words select-all as the loaded rows when the list is truncated', () => {
    m.useShadowDetections.mockReturnValue(
      queryResult(list({ truncated: true, data: [detection(), detection({ id: OTHER_ID, revision: 1 })] }))
    );
    renderTab();
    showCaseDetections();
    fireEvent.click(within(screen.getByTestId(`admin-table-select-${DETECTION_ID}`)).getByRole('checkbox'));
    expect(screen.getByTestId('admin-select-all-matching-btn').textContent).toBe('Select all 2 loaded');
  });

  it('labels an automation verdict as such in the row and the history', async () => {
    m.useShadowDetections.mockReturnValue(queryResult(list({ data: [automated] })));
    renderTab();

    expect(screen.getByTestId(`shadow-detection-verdict-${DETECTION_ID}`).textContent).toBe(
      'Insufficient evidence (automation)'
    );
    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${DETECTION_ID}`));
    const history = await screen.findByTestId('shadow-detection-history');
    expect(within(history).getAllByText(/Graded by automation/).length).toBeGreaterThan(0);
    expect(within(history).queryByText(/reviewer automation/i)).toBeNull();
  });

  it('counts automation verdicts apart from admin verdicts in the summary', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list({ summary: [summaryRow({ recorded: 20, automated: 4 })] })));
    renderAccuracy();
    const strip = screen.getByTestId('shadow-detection-summary-signupNetworkBurst-v1');
    expect(within(strip).getByTestId('shadow-detection-summary-signupNetworkBurst-v1-automated').textContent).toBe('4');
    // 20 recorded - 15 admin-graded - 4 automation.
    expect(within(strip).getByText('1 waiting')).toBeTruthy();
  });

  it('reads the automation filter from the URL', () => {
    m.search = { detectionVerdict: 'automated' };
    renderTab();
    expect(m.useShadowDetections).toHaveBeenCalledWith({ detector: undefined, verdict: 'automated' });
  });
});

const campaignGroupOf = (direct: string[], transitive: string[] = [], truncated = false): CampaignGroupRow => ({
  policyVersion: 1,
  window: { from: '2026-10-27T10:00:00.000Z', to: '2026-10-30T10:00:00.000Z' },
  firstObservedAt: '2026-10-29T10:00:00.000Z',
  lastObservedAt: '2026-10-30T10:00:00.000Z',
  members: [
    ...direct.map(userId => ({
      userId,
      membership: 'direct' as const,
      linkCount: 2,
      signedUpAt: '2026-10-29T09:00:00.000Z',
    })),
    ...transitive.map(userId => ({
      userId,
      membership: 'transitive' as const,
      linkCount: 1,
      signedUpAt: '2026-10-29T09:00:00.000Z',
    })),
  ],
  links: [],
  evidence: [
    {
      relationship: 'fingerprint',
      axis: 'client',
      value: 'fp',
      label: 'Client fingerprint fp',
      population: 3,
      userIds: direct,
    },
  ],
  ignored: [],
  unknown: { fingerprint: 0, network: 0 },
  truncated,
  totals: { direct: direct.length, transitive: transitive.length, links: direct.length },
});

describe('campaign nesting', () => {
  const [memberA, memberB, memberC, outsider, transitiveMember] = ['1', '2', '3', '4', '5'].map(char =>
    char.repeat(24)
  );
  const [campaignId, otherCampaignId] = ['c1', 'c2'].map(prefix => prefix.padEnd(24, '0'));
  const campaign = (id = campaignId, members = campaignGroupOf([memberA, memberB, memberC])): ShadowDetectionRow =>
    detection({
      id,
      detector: 'accountCampaign',
      summary: '3 accounts linked by client fingerprint',
      userIds: members.members.map(member => member.userId),
      group: members,
    });
  const single = (id: string, userId: string, over: Partial<ShadowDetectionRow> = {}): ShadowDetectionRow =>
    detection({ id: id.padEnd(24, '0'), userIds: [userId], ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    m.search = {};
    m.verdictError = null;
    m.currentUser = { isAdmin: true };
    m.advisory = { data: undefined };
  });

  it('nests covered single-account rows, graded or not, and leaves uncovered rows out', () => {
    const graded = single('a2', memberA, { verdict: 'legitimate_human' });
    const rows = [campaign(), single('a1', memberA), graded, single('b1', memberB), single('d1', outsider)];
    expect(nestUnderCampaigns(rows)).toEqual([{ campaign: rows[0], members: [rows[1], graded, rows[3]] }]);
  });

  it('nests transitive members, puts a shared member under the first campaign only, and skips empty or groupless campaigns', () => {
    const first = campaign(campaignId, campaignGroupOf([memberA, memberB], [transitiveMember]));
    const second = campaign(otherCampaignId, campaignGroupOf([memberA, memberC]));
    const groupless = detection({
      id: 'c3'.padEnd(24, '0'),
      detector: 'accountCampaign',
      userIds: [memberC],
      group: null,
    });
    const shared = single('a1', memberA);
    const viaTransitive = single('e1', transitiveMember);
    expect(nestUnderCampaigns([first, second, groupless, shared, viaTransitive])).toEqual([
      { campaign: first, members: [shared, viaTransitive] },
    ]);
    expect(nestUnderCampaigns([])).toEqual([]);
    expect(nestUnderCampaigns([second])).toEqual([]);
  });

  it('folds the campaign into its case, with its uncovered rows apart, and switches groupings', () => {
    const rows = [
      single('d1', outsider),
      single('a1', memberA),
      campaign(),
      single('b1', memberB),
      single('a2', memberA),
    ];
    m.useShadowDetections.mockReturnValue(queryResult(list({ data: rows })));
    renderTab();
    const order = () => screen.getAllByTestId(/^shadow-detection-row-/).map(row => row.dataset.testid);
    const rowIds = (ids: string[]) => ids.map(id => `shadow-detection-row-${id}`);

    expect(screen.getByTestId(`detection-case-${campaignId}`)).toBeTruthy();
    expect(order()).toEqual(rowIds([rows[0].id]));

    fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));
    expect(screen.queryByTestId(`detection-case-${campaignId}`)).toBeNull();
    expect(screen.getByTestId(`admin-table-group-${memberA}`)).toBeTruthy();

    fireEvent.click(screen.getByTestId('shadow-detection-group-by-none'));
    expect(screen.queryAllByTestId(/^admin-table-group-/)).toEqual([]);
    expect(order()).toEqual(rowIds(rows.map(row => row.id)));

    fireEvent.click(screen.getByTestId('shadow-detection-group-by-case'));
    expect(screen.getByTestId(`detection-case-${campaignId}`)).toBeTruthy();
  });

  it('cascades only to open detections of direct members', () => {
    const owner = campaign(campaignId, campaignGroupOf([memberA, memberB], [transitiveMember]));
    const open = single('a1', memberA);
    const graded = single('b1', memberB, { verdict: 'legitimate_human' });
    const viaTransitive = single('e1', transitiveMember);
    expect(campaignCascade(owner, [open, graded, viaTransitive])).toEqual([open]);
  });

  describe('grading a campaign', () => {
    const owner = campaign(campaignId, campaignGroupOf([memberA, memberB, memberC], [transitiveMember]));
    const openA = single('a1', memberA, { revision: 2 });
    const gradedA = single('a2', memberA, { verdict: 'legitimate_human' });
    const openB = single('b1', memberB, { revision: 7 });
    const viaTransitive = single('e1', transitiveMember);
    const unrelated = single('d1', outsider);
    const openCampaignDialog = async () => {
      m.useShadowDetections.mockReturnValue(
        queryResult(list({ data: [owner, openA, gradedA, openB, viaTransitive, unrelated] }))
      );
      renderTab();
      showCaseDetections();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${campaignId}`));
      return screen.findByTestId('shadow-detection-verdict-dialog');
    };
    const confirm = (dialog: HTMLElement) => {
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
    };

    it('records confirmed abuse on the campaign and its open direct-member detections', async () => {
      m.bulkMutateAsync.mockResolvedValue({ graded: [owner, openA, openB], conflicts: [], missing: [], failed: [] });
      const dialog = await openCampaignDialog();
      expect(within(dialog).queryByTestId('shadow-detection-apply-campaign-checkbox')).toBeNull();
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      const box = within(dialog).getByTestId('shadow-detection-apply-campaign-checkbox');
      expect(box).toBeChecked();
      expect(within(dialog).getByText(/the 2 open detections of this campaign's direct members$/)).toBeTruthy();
      confirm(dialog);

      await waitFor(() =>
        expect(m.bulkMutateAsync).toHaveBeenCalledWith({
          items: [
            { id: campaignId, expectedRevision: 4 },
            { id: openA.id, expectedRevision: 2 },
            { id: openB.id, expectedRevision: 7 },
          ],
          verdict: 'confirmed_abuse',
          reason: 'Reviewed account activity',
        })
      );
      expect(m.mutateAsync).not.toHaveBeenCalled();
    });

    it('records the assessment decision on the campaign and cascades the members in bulk', async () => {
      m.advisory = {
        data: {
          advisories: [
            {
              userId: memberA,
              detectionId: campaignId,
              assessmentId: 'assessment-1',
              detector: 'accountCampaign',
              abuseProbability: 0.9,
              assessedAt: '2026-10-30T11:00:00.000Z',
            },
          ],
        },
      };
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: { ...owner, verdict: 'confirmed_abuse' } });
      m.bulkMutateAsync.mockResolvedValue({ graded: [openA, openB], conflicts: [], missing: [], failed: [] });
      m.useShadowDetections.mockReturnValue(
        queryResult(list({ data: [owner, openA, gradedA, openB, viaTransitive, unrelated] }))
      );
      renderTab();
      showCaseDetections();
      fireEvent.keyDown(screen.getByTestId(`shadow-detection-row-${campaignId}`), { key: 'a' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      expect(within(dialog).getByTestId('shadow-detection-apply-campaign-checkbox')).toBeChecked();
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));

      await waitFor(() =>
        expect(m.bulkMutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              { id: openA.id, expectedRevision: 2 },
              { id: openB.id, expectedRevision: 7 },
            ],
            verdict: 'confirmed_abuse',
          })
        )
      );
      expect(m.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ id: campaignId, aiDecision: { assessmentId: 'assessment-1' } })
      );
    });

    it('grades no member when the assessed campaign verdict conflicts', async () => {
      m.advisory = {
        data: {
          advisories: [
            {
              userId: memberA,
              detectionId: campaignId,
              assessmentId: 'assessment-1',
              detector: 'accountCampaign',
              abuseProbability: 0.9,
              assessedAt: '2026-10-30T11:00:00.000Z',
            },
          ],
        },
      };
      m.mutateAsync.mockResolvedValue({ status: 'conflict', item: { ...owner, revision: 5 }, message: null });
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [owner, openA, openB] })));
      renderTab();
      showCaseDetections();
      fireEvent.keyDown(screen.getByTestId(`shadow-detection-row-${campaignId}`), { key: 'a' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));

      await waitFor(() => expect(m.mutateAsync).toHaveBeenCalledTimes(1));
      await screen.findByText(/Another admin graded this detection first/);
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    it('does not record the assessed campaign verdict twice when the member batch is retried', async () => {
      m.advisory = {
        data: {
          advisories: [
            {
              userId: memberA,
              detectionId: campaignId,
              assessmentId: 'assessment-1',
              detector: 'accountCampaign',
              abuseProbability: 0.9,
              assessedAt: '2026-10-30T11:00:00.000Z',
            },
          ],
        },
      };
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: { ...owner, verdict: 'confirmed_abuse' } });
      m.bulkMutateAsync
        .mockRejectedValueOnce(new Error('Network down'))
        .mockResolvedValue({ graded: [openA, openB], conflicts: [], missing: [], failed: [] });
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [owner, openA, openB] })));
      renderTab();
      showCaseDetections();
      fireEvent.keyDown(screen.getByTestId(`shadow-detection-row-${campaignId}`), { key: 'a' });
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));
      await waitFor(() => expect(m.bulkMutateAsync).toHaveBeenCalledTimes(1));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-confirm-btn'));

      await waitFor(() => expect(m.bulkMutateAsync).toHaveBeenCalledTimes(2));
      expect(m.mutateAsync).toHaveBeenCalledTimes(1);
    });

    it('says the cascade covers only the loaded rows when the list was truncated', async () => {
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [owner, openA], truncated: true })));
      renderTab();
      showCaseDetections();
      fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${campaignId}`));
      const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      expect(
        within(dialog).getByText(/the 1 open detection of this campaign's direct members \(loaded rows only\)$/)
      ).toBeTruthy();
    });

    it('says a selected campaign is graded alone in the selection dialog', () => {
      m.useShadowDetections.mockReturnValue(queryResult(list({ data: [owner, openA] })));
      renderTab();
      showCaseDetections();
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${campaignId}`)).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
      expect(screen.getByTestId('shadow-detection-bulk-verdict-dialog').textContent).toContain(
        "A selected campaign is graded alone: its members' detections are graded only if selected too."
      );
    });

    it('records any other verdict on the campaign alone', async () => {
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: { ...owner, verdict: 'legitimate_human' } });
      const dialog = await openCampaignDialog();
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human'));
      expect(within(dialog).queryByTestId('shadow-detection-apply-campaign-checkbox')).toBeNull();
      confirm(dialog);

      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ id: campaignId, verdict: 'legitimate_human' })
        )
      );
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    it('records confirmed abuse on the campaign alone when the box is unticked', async () => {
      m.mutateAsync.mockResolvedValue({ status: 'recorded', item: { ...owner, verdict: 'confirmed_abuse' } });
      const dialog = await openCampaignDialog();
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      fireEvent.click(within(dialog).getByTestId('shadow-detection-apply-campaign-checkbox'));
      confirm(dialog);

      await waitFor(() =>
        expect(m.mutateAsync).toHaveBeenCalledWith(
          expect.objectContaining({ id: campaignId, verdict: 'confirmed_abuse' })
        )
      );
      expect(m.bulkMutateAsync).not.toHaveBeenCalled();
    });

    it('surfaces a member detection that changed since the page loaded', async () => {
      m.bulkMutateAsync.mockResolvedValue({
        graded: [owner, openA],
        conflicts: [{ ...openB, revision: 8 }],
        missing: [],
        failed: [],
      });
      const dialog = await openCampaignDialog();
      fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
      confirm(dialog);

      expect((await screen.findByTestId('shadow-detection-bulk-notice')).textContent).toContain(
        '1 detection changed since this page loaded and kept their verdict'
      );
    });
  });

  it('shows no case when a campaign has no other detection listed', () => {
    m.useShadowDetections.mockReturnValue(queryResult(list({ data: [campaign(), single('d1', outsider)] })));
    renderTab();
    expect(screen.queryByTestId(`detection-case-${campaignId}`)).toBeNull();
  });
});

describe('detection cases', () => {
  const [A, B, C, D] = ['1', '2', '3', '4'].map(char => char.repeat(24));
  const CORE = 'c1'.padEnd(24, '0');
  const SYNC = 'd1'.padEnd(24, '0');
  const single = (id: string, userId: string, over: Partial<ShadowDetectionRow> = {}): ShadowDetectionRow =>
    detection({ id: id.padEnd(24, '0'), userIds: [userId], detectedAt: '2026-10-29T10:00:00.000Z', ...over });
  const core = detection({
    id: CORE,
    detector: 'accountCampaign',
    summary: '3 accounts linked by client fingerprint',
    userIds: [A, B, C],
    group: campaignGroupOf([A, B, C]),
  });
  // Shares A and B with the core and also names D, which nothing else links.
  const sync = detection({
    id: SYNC,
    detector: 'completionSynchrony',
    summary: 'Accounts ran completions together',
    userIds: [A, B, D],
    detectedAt: '2026-10-30T09:00:00.000Z',
  });
  const a1 = single('a1', A);
  const b1 = single('b1', B);
  const loner = single('e1', '5'.repeat(24));
  const caseList = (over: Partial<ShadowDetectionListResponse> = {}) =>
    list({ data: [loner, a1, core, b1, sync], ...over });
  const show = (data = caseList()) => {
    m.useShadowDetections.mockReturnValue(queryResult(data));
    return renderTab();
  };
  const testId = `detection-case-${CORE}`;
  const toggle = () => screen.getByTestId(`${testId}-toggle-btn`);
  const rowOrder = () =>
    screen
      .queryAllByTestId(/^shadow-detection-row-/)
      .map(row => row.dataset.testid?.replace('shadow-detection-row-', ''));
  const account = (userId: string, credits: number | null, status: 'active' | 'suspended' = 'active') => ({
    userId,
    status,
    signupMethod: null,
    currentCredits: credits,
    activeApiKeys: 0,
    sameMailboxAccounts: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    m.search = {};
    m.verdictError = null;
    m.currentUser = { isAdmin: true };
    m.advisory = { data: undefined };
  });

  it('starts collapsed, ahead of the detections in no case', () => {
    show();
    expect(within(screen.getByTestId(testId)).getByRole('heading', { name: '3 linked accounts' })).toBeTruthy();
    expect(screen.getByTestId(`${testId}-status`).textContent).toBe('4 to review');
    expect(toggle()).toHaveAccessibleName('Show details for 3 linked accounts');
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(rowOrder()).toEqual([loner.id]);
    expect(within(screen.getByTestId(testId)).queryByRole('checkbox')).toBeNull();
  });

  it('marks a collapsed case with accounts still spending, and says how many', async () => {
    const spent = { credits: 40, organizationCredits: 0 };
    show(
      caseList({
        spendingNow: [
          { ...spent, detectionId: a1.id, userId: A },
          { ...spent, detectionId: CORE, userId: A, credits: 100, organizationCredits: 100 },
          { ...spent, detectionId: b1.id, userId: B },
          { ...spent, detectionId: loner.id, userId: '5'.repeat(24) },
        ],
      })
    );
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    const chip = screen.getByTestId(`${testId}-credits-spending-now`);
    expect(chip).toHaveTextContent('Spending now');
    fireEvent.mouseOver(chip);
    expect((await screen.findByRole('tooltip')).textContent).toBe(
      '2 of 3 linked accounts used 140 credits after their first unreviewed detection. An organization paid 100 credits of that.'
    );
  });

  it('counts only the unsuspended accounts of a mixed case', async () => {
    const spent = { credits: 40, organizationCredits: 0 };
    show(
      caseList({
        accounts: [account(A, 0, 'suspended'), account(B, 10), account(C, 10)],
        spendingNow: [
          { ...spent, detectionId: a1.id, userId: A },
          { ...spent, detectionId: b1.id, userId: B },
        ],
      })
    );
    fireEvent.mouseOver(screen.getByTestId(`${testId}-credits-spending-now`));
    expect((await screen.findByRole('tooltip')).textContent).toBe(
      '1 of 2 linked accounts used 40 credits after its first unreviewed detection. 1 suspended account is not counted.'
    );
  });

  it.each([
    ['spent', [{ detectionId: a1.id, userId: A, credits: 40, organizationCredits: 0 }]],
    ['have unknown spending', null],
  ])('shows no case chip when every account is suspended and some %s', (_label, spendingNow) => {
    show(caseList({ accounts: [A, B, C].map(userId => account(userId, 0, 'suspended')), spendingNow }));
    expect(screen.getByTestId(testId)).toBeTruthy();
    expect(screen.queryByTestId(`${testId}-credits-spending-now`)).toBeNull();
  });

  it('says a case count may be low when the list was cut', async () => {
    show(
      caseList({
        truncated: true,
        spendingNow: [{ detectionId: a1.id, userId: A, credits: 40, organizationCredits: 0 }],
      })
    );
    fireEvent.mouseOver(screen.getByTestId(`${testId}-credits-spending-now`));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^At least 1 of 3 linked accounts used 40 credits/);
  });

  it('marks case spending as unknown when it could not be read, and shows no chip when nobody is spending', () => {
    const { unmount } = show(caseList({ spendingNow: null }));
    expect(screen.getByTestId(`${testId}-credits-spending-now`)).toHaveTextContent('Spending unknown');
    unmount();
    show();
    expect(screen.queryByTestId(`${testId}-credits-spending-now`)).toBeNull();
  });

  it('keeps focus on the toggle and points it at the panel it opens', () => {
    show();
    const panel = () => screen.queryByTestId(`${testId}-panel`);
    expect(panel()).toBeNull();
    toggle().focus();
    fireEvent.click(toggle());
    expect(toggle()).toHaveFocus();
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(toggle()).toHaveAccessibleName('Hide details for 3 linked accounts');
    expect(toggle()).toHaveAttribute('aria-controls', panel()?.id);
    fireEvent.click(toggle());
    expect(panel()).toBeNull();
    expect(rowOrder()).toEqual([loner.id]);
  });

  it('joins a multi-account detection and lists its extra account under Not in this case', () => {
    show();
    fireEvent.click(toggle());
    expect(screen.getByText('Accounts in this case (3)')).toBeTruthy();
    expect(screen.getByText('Detections (4)')).toBeTruthy();
    expect(screen.getByText('Not in this case (1)')).toBeTruthy();
    expect(
      screen.getByText(
        "Named in a detection here, but not linked strongly enough. Don't treat as abuse without checking."
      )
    ).toBeTruthy();
    expect(screen.queryByTestId(`${testId}-accounts-${D}`)).toBeNull();
    expect(screen.getByTestId(`${testId}-other-accounts-${D}`)).toHaveTextContent('Shares 1 detection with 2 accounts');
    expect(screen.getByTestId(`${testId}-accounts-${A}`)).toHaveTextContent(
      'In 3 of 4 detections, with 2 of the other accounts'
    );
  });

  it('has no Not in this case section when every named account belongs', () => {
    show(list({ data: [core, a1] }));
    fireEvent.click(toggle());
    expect(screen.queryByText(/Not in this case/)).toBeNull();
  });

  it('shows two accounts and two detections until asked for the rest', () => {
    show();
    fireEvent.click(toggle());
    expect(rowOrder()).toEqual([a1.id, CORE, loner.id]);
    expect(screen.queryByTestId(`${testId}-accounts-${C}`)).toBeNull();

    const moreAccounts = screen.getByTestId(`${testId}-accounts-show-more-btn`);
    expect(moreAccounts).toHaveTextContent('Show 1 more');
    fireEvent.click(moreAccounts);
    expect(screen.getByTestId(`${testId}-accounts-link-${C}`)).toHaveFocus();

    const moreDetections = screen.getByTestId(`${testId}-detections-show-more-btn`);
    expect(moreDetections).toHaveTextContent('Show 2 more');
    fireEvent.click(moreDetections);
    expect(rowOrder()).toEqual([a1.id, CORE, b1.id, SYNC, loner.id]);
    expect(screen.getByTestId(`shadow-detection-row-${b1.id}`)).toHaveFocus();
    expect(screen.queryByTestId(`${testId}-detections-show-more-btn`)).toBeNull();
  });

  it('shows what is known about each account, and Unknown where a read failed', () => {
    show(
      caseList({
        accounts: [account(A, 1200), account(B, 0, 'suspended'), account(C, 5)],
        accountPaid: [
          { userId: A, hasPaid: true, paymentFlagged: null },
          { userId: B, hasPaid: false, paymentFlagged: null },
        ],
      })
    );
    expect(screen.getByTestId(`${testId}-credits`)).toHaveTextContent('1,205');
    fireEvent.click(toggle());
    expect(screen.getByTestId(`${testId}-meta`)).toHaveTextContent(
      '4 detections from 3 detectors. 1,205 credits left.'
    );
    fireEvent.click(screen.getByTestId(`${testId}-accounts-show-more-btn`));
    const cells = (userId: string) =>
      within(screen.getByTestId(`${testId}-accounts-${userId}`))
        .getAllByRole('cell')
        .slice(1, 3)
        .map(cell => cell.textContent);
    expect(cells(A)).toEqual(['Credits left 1,200', 'Has paid Yes']);
    expect(cells(B)).toEqual(['Credits left 0', 'Has paid No']);
    expect(cells(C)).toEqual(['Credits left 5', 'Has paid Unknown']);
    expect(screen.getByTestId(`${testId}-accounts-${B}`)).toHaveTextContent('Suspended');
  });

  it('gives no credit total when one balance is unknown', () => {
    show(caseList({ accounts: [account(A, 1200), account(B, null), account(C, 5)] }));
    expect(screen.getByTestId(`${testId}-credits`)).toHaveTextContent('Unknown');
    fireEvent.click(toggle());
    expect(screen.getByTestId(`${testId}-meta`)).toHaveTextContent('Unknown credits left.');
  });

  it('marks a case whose detections are all graded as reviewed', () => {
    m.search = { detectionVerdict: 'all' };
    show(list({ data: [core, a1].map(row => ({ ...row, verdict: 'confirmed_abuse' as const })) }));
    expect(screen.getByTestId(`${testId}-status`).textContent).toBe('All reviewed');
    expect(screen.getByTestId(`${testId}-status`).dataset.tone).toBe('neutral');
  });

  it.each([
    ['the default filters', {}, false, false],
    ['a cut list', {}, true, true],
    ['a detector filter', { detectionDetector: 'accountCampaign' }, false, true],
    ['a verdict filter', { detectionVerdict: 'confirmed_abuse' }, false, true],
    ['every verdict', { detectionVerdict: 'all' }, false, false],
  ])('says detections may be hidden with %s', (_label, search, truncated, said) => {
    m.search = search;
    show(caseList({ truncated }));
    fireEvent.click(toggle());
    expect(
      screen
        .getByTestId(`${testId}-meta`)
        .textContent?.includes('Some detections may be hidden by the filters or the list limit.')
    ).toBe(said);
  });

  const briefFor = (conclusion: DetectionCaseBrief['conclusion'], headline: string): DetectionCaseBrief => ({
    conclusion,
    headline,
    recommendedVerdict: conclusion === 'likely_legitimate' ? 'legitimate_human' : null,
    recommendedAction: { kind: 'none' },
    reasons: [],
    members: [],
    excludedFromAction: [],
  });
  const reason = () => screen.getByTestId(`shadow-detection-reason-case-${CORE}`);

  it('gives the strongest unreviewed reason on the case row, and the newest of equals', () => {
    show(
      caseList({
        data: [loner, { ...b1, verdict: 'confirmed_abuse' }, a1, core, sync],
        briefs: [
          { detectionId: b1.id, brief: briefFor('likely_abuse', 'Already graded') },
          { detectionId: CORE, brief: briefFor('needs_review', 'Newer doubt') },
          { detectionId: SYNC, brief: briefFor('needs_review', 'Older doubt') },
          { detectionId: a1.id, brief: briefFor('likely_legitimate', 'Looks fine') },
        ],
      })
    );
    expect(reason()).toHaveTextContent('Newer doubt');
    expect(reason()).toHaveTextContent('Needs review');
    expect(reason()).toHaveTextContent('Suggested: check the accounts before deciding');
  });

  it('suggests no next step on a case with nothing left to review', () => {
    m.search = { detectionVerdict: 'all' };
    show(
      list({
        data: [core, a1].map(row => ({ ...row, verdict: 'confirmed_abuse' as const })),
        briefs: [{ detectionId: CORE, brief: briefFor('needs_review', 'Settled doubt') }],
      })
    );
    expect(reason()).toHaveTextContent('Settled doubt');
    expect(reason()).not.toHaveTextContent('Suggested:');
  });

  const singles = (rows: ShadowDetectionRow[]) => {
    show(list({ data: rows }));
    fireEvent.click(screen.getByTestId('shadow-detection-group-by-none'));
  };

  it.each([
    ['detector', { detector: 'completionSynchrony' }, { detector: 'accountCampaign' }],
    ['wouldAction', { wouldAction: 'limit' }, { wouldAction: 'contain' }],
    ['verdict', { verdict: 'legitimate_human' }, { verdict: 'confirmed_abuse' }],
  ] as const)('sorts by %s', (sort, first, second) => {
    m.search = { detectionVerdict: 'all' };
    singles([single('a1', A, first), single('b1', B, second)]);
    expect(rowOrder()).toEqual([a1.id, b1.id]);
    fireEvent.click(screen.getByTestId('shadow-detection-sort'));
    fireEvent.click(screen.getByTestId(`shadow-detection-sort-${sort}`));
    expect(rowOrder()).toEqual([b1.id, a1.id]);
  });

  it.each([
    ['one account by its masked address', [A], true, 'fi***@example.test'],
    ['one account with no address by its id', [A], false, A],
    ['several accounts by their number', [A, B], false, '2 accounts'],
    ['no account by its IP', [], false, '203.0.113.7'],
  ])('names %s', (_label, userIds, masked, who) => {
    const caseAccounts = masked
      ? [{ userId: A, maskedEmail: who } as ShadowDetectionListResponse['caseAccounts'][number]]
      : [];
    show(list({ data: [detection({ userIds })], caseAccounts }));
    expect(screen.getByTestId(`shadow-detection-details-btn-${DETECTION_ID}`)).toHaveAccessibleName(
      `Show details for ${who}`
    );
  });

  it('says when a row names no account and no address', () => {
    show(list({ data: [detection({ userIds: [], network: null })] }));
    expect(screen.getByTestId(`shadow-detection-details-btn-${DETECTION_ID}`)).toHaveAccessibleName(
      'Show details for No account'
    );
  });

  it('shows when a campaign was last observed, and when it was detected in the details', () => {
    const lastObservedAt = '2026-10-31T12:00:00.000Z';
    show(list({ data: [{ ...core, group: { ...campaignGroupOf([A, B, C]), lastObservedAt } }] }));
    const row = screen.getByTestId(`shadow-detection-row-${CORE}`);
    const times = () => Array.from(row.querySelectorAll('time'), time => time.getAttribute('datetime'));
    // Once beside the detector for phones, once in the "Last seen" column.
    expect(times()).toEqual([lastObservedAt, lastObservedAt]);
    fireEvent.click(screen.getByTestId(`shadow-detection-details-btn-${CORE}`));
    const details = screen.getByTestId(`shadow-detection-details-${CORE}`);
    expect(details.querySelector('time')?.getAttribute('datetime')).toBe(core.detectedAt);
  });

  it('marks spending as unknown on a row naming several accounts when a read failed', () => {
    show(list({ data: [core], spendingNow: null }));
    expect(screen.getByTestId(`shadow-detection-credits-${CORE}-spending-now`)).toHaveTextContent('Spending unknown');
  });

  it.each([
    ['several accounts', [A, B], true],
    ['one account', [A], false],
  ])('chips a spending account in the details only for %s', (_label, userIds, chipped) => {
    show(
      list({
        data: [detection({ userIds })],
        accounts: userIds.map(userId => account(userId, 5)),
        spendingNow: [{ detectionId: DETECTION_ID, userId: A, credits: 40, organizationCredits: 0 }],
      })
    );
    openDetails();
    const line = `shadow-detection-account-${DETECTION_ID}-${A}`;
    expect(screen.queryByTestId(`${line}-spend-spending-now`) !== null).toBe(chipped);
  });

  it('falls back to a detector summary, with no conclusion, when no detection has a brief', () => {
    show();
    expect(reason().textContent).toBe(core.summary);
  });

  describe('the most urgent order', () => {
    const hour = (value: number) => `2026-10-30T${String(value).padStart(2, '0')}:00:00.000Z`;
    const one = (id: string, digit: string, at: number, over: Partial<ShadowDetectionRow> = {}) => ({
      ...single(id, `9${digit}`.repeat(12)),
      detectedAt: hour(at),
      ...over,
    });
    const spent = (row: ShadowDetectionRow, userId = row.userIds[0]) => ({
      detectionId: row.id,
      userId,
      credits: 40,
      organizationCredits: 0,
    });
    const legitimate = one('e1', '1', 23);
    const unknown = one('e2', '2', 22);
    const doubt = one('e3', '3', 21);
    const olderDoubt = one('e4', '4', 20);
    const spendingDoubt = one('e5', '5', 19);
    const abuse = one('e6', '6', 18);
    const spendingAbuse = one('e7', '7', 17);
    const done = one('e8', '8', 23, { verdict: 'confirmed_abuse' });
    const oldCore = { ...core, detectedAt: hour(2) };
    const oldSync = { ...sync, detectedAt: hour(1) };
    const data = [done, legitimate, unknown, doubt, olderDoubt, spendingDoubt, abuse, spendingAbuse, oldCore, oldSync];
    const urgentList = (over: Partial<ShadowDetectionListResponse> = {}) =>
      list({
        data,
        briefs: [
          { detectionId: done.id, brief: briefFor('likely_abuse', 'Graded') },
          { detectionId: legitimate.id, brief: briefFor('likely_legitimate', 'Fine') },
          { detectionId: doubt.id, brief: briefFor('needs_review', 'Doubt') },
          { detectionId: olderDoubt.id, brief: briefFor('needs_review', 'Doubt') },
          { detectionId: spendingDoubt.id, brief: briefFor('needs_review', 'Doubt') },
          { detectionId: abuse.id, brief: briefFor('likely_abuse', 'Abuse') },
          { detectionId: spendingAbuse.id, brief: briefFor('likely_abuse', 'Abuse') },
          { detectionId: CORE, brief: briefFor('needs_review', 'Doubt') },
          { detectionId: SYNC, brief: briefFor('likely_abuse', 'Abuse') },
        ],
        spendingNow: [spent(spendingDoubt), spent(spendingAbuse)],
        ...over,
      });
    /** Case and single rows top to bottom, by detection id. */
    const shown = () =>
      screen
        .getAllByTestId(/^(shadow-detection-row|detection-case)-[0-9a-f]{24}$/)
        .map(row => row.dataset.testid?.slice(-24));
    const ids = (...rows: ShadowDetectionRow[]) => rows.map(row => row.id);

    beforeEach(() => {
      m.search = { detectionVerdict: 'all' };
    });

    it('is the default, and places cases among single detections by their strongest reason', () => {
      show(urgentList());
      expect(screen.getByTestId('shadow-detection-sort')).toHaveTextContent('Sort: Most urgent');
      expect(shown()).toEqual(
        ids(spendingAbuse, abuse, oldCore, spendingDoubt, doubt, olderDoubt, unknown, legitimate, done)
      );
    });

    it('raises a case above others once any of its accounts is spending', () => {
      show(urgentList({ spendingNow: [spent(oldCore, A)] }));
      expect(shown()[0]).toBe(CORE);
    });

    it('mixes cases with single detections in the time orders too', () => {
      show(urgentList());
      const pick = (sort: string) => {
        fireEvent.click(screen.getByTestId('shadow-detection-sort'));
        fireEvent.click(screen.getByTestId(`shadow-detection-sort-${sort}`));
      };
      pick('oldest');
      expect(shown().slice(0, 2)).toEqual(ids(oldCore, spendingAbuse));
      pick('newest');
      expect(shown().slice(-2)).toEqual(ids(spendingAbuse, oldCore));
    });

    it('ranks a case by its most urgent detection when another has no suggestion', () => {
      const briefs = [
        { detectionId: legitimate.id, brief: briefFor('likely_legitimate', 'Fine') },
        { detectionId: CORE, brief: briefFor('likely_legitimate', 'Fine') },
      ];
      show(urgentList({ data: [legitimate, oldCore, oldSync], briefs, spendingNow: [] }));
      expect(shown()).toEqual(ids(oldCore, legitimate));
    });

    it('puts the account with the most urgent detection first when grouped by account', () => {
      const [calm, urgent] = ['7a'.repeat(12), '7b'.repeat(12)];
      const calmRows = [one('d1', '1', 23), one('d2', '1', 22)].map(row => ({ ...row, userIds: [calm] }));
      const urgentRows = [one('d3', '2', 5), one('d4', '2', 4)].map(row => ({ ...row, userIds: [urgent] }));
      const briefs = [
        ...calmRows.map(row => ({ detectionId: row.id, brief: briefFor('needs_review', 'Doubt') })),
        { detectionId: urgentRows[0].id, brief: briefFor('needs_review', 'Doubt') },
        { detectionId: urgentRows[1].id, brief: briefFor('likely_abuse', 'Abuse') },
      ];
      show(urgentList({ data: [...calmRows, ...urgentRows], briefs, spendingNow: [] }));
      fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));
      expect(shown()).toEqual(ids(urgentRows[1], urgentRows[0], ...calmRows));
    });

    describe('for a fast-key detection whose account paid', () => {
      const payer = '9c'.repeat(12);
      const fastKey = (linkKinds = 0) =>
        one('f1', '9', 23, {
          detector: 'fastKeyFarming',
          userIds: [payer],
          signals: [{ key: 'accountLinkKinds', label: 'Links', observed: linkKinds, threshold: 1 }],
        });
      // One account alone needs review; it reads as likely abuse only as part of a larger case.
      const showPaid = (
        row: ShadowDetectionRow,
        paid: ShadowDetectionListResponse['accountPaid'],
        conclusion: DetectionCaseBrief['conclusion'] = 'needs_review'
      ) =>
        show(
          urgentList({
            data: [row, abuse, doubt, legitimate],
            briefs: [
              { detectionId: row.id, brief: briefFor(conclusion, 'Fast key') },
              { detectionId: doubt.id, brief: briefFor('needs_review', 'Doubt') },
              { detectionId: abuse.id, brief: briefFor('likely_abuse', 'Abuse') },
              { detectionId: legitimate.id, brief: briefFor('likely_legitimate', 'Fine') },
            ],
            spendingNow: [spent(row)],
            accountPaid: paid,
          })
        );
      const chip = (id: string) => screen.queryByTestId(`shadow-detection-credits-${id}-has-paid`);

      it('ranks it with likely legitimate and marks the row after its spending chip', () => {
        const row = fastKey();
        showPaid(row, [{ userId: payer, hasPaid: true, paymentFlagged: false }]);
        expect(shown()).toEqual(ids(abuse, doubt, row, legitimate));
        expect(chip(row.id)).toHaveTextContent('Has paid');
        expect(chip(row.id)?.previousElementSibling).toHaveTextContent('Spending now');
        expect(chip(abuse.id)).toBeNull();
      });

      it.each([
        ['it is linked to other accounts', 1, true, false, 'Has paid'],
        ['the payment was flagged', 0, true, true, 'Paid, flagged'],
        ['the account has not paid', 0, false, null, null],
      ])('keeps its rank when %s', (_name, linkKinds, hasPaid, paymentFlagged, label) => {
        const row = fastKey(linkKinds);
        showPaid(row, [{ userId: payer, hasPaid, paymentFlagged }]);
        expect(shown()).toEqual(ids(abuse, row, doubt, legitimate));
        expect(chip(row.id)?.textContent ?? null).toBe(label);
      });

      it('keeps it first when it reads as likely abuse, still saying it has paid', () => {
        const row = fastKey();
        showPaid(row, [{ userId: payer, hasPaid: true, paymentFlagged: false }], 'likely_abuse');
        expect(shown()).toEqual(ids(row, abuse, doubt, legitimate));
        expect(chip(row.id)).toHaveTextContent('Has paid');
      });

      it.each([
        ['every account in it has paid', true, 'Has paid'],
        ['one of its accounts has not', false, null],
      ])('marks a case row only when every account has paid: %s', (_name, allPaid, label) => {
        show(
          caseList({
            data: [core, a1],
            accountPaid: [A, B, C].map(userId => ({
              userId,
              hasPaid: allPaid || userId !== C,
              paymentFlagged: false,
            })),
          })
        );
        const caseChip = within(screen.getByTestId(testId)).queryByTestId(`${testId}-credits-has-paid`);
        expect(caseChip?.textContent ?? null).toBe(label);
      });

      it('marks the account header too, after its spending chip', () => {
        const row = fastKey();
        const second = { ...row, id: 'f2'.repeat(12), detectedAt: hour(22) };
        show(
          urgentList({
            data: [row, second],
            accounts: [account(payer, 5)],
            spendingNow: [spent(row)],
            accountPaid: [{ userId: payer, hasPaid: true, paymentFlagged: false }],
          })
        );
        fireEvent.click(screen.getByTestId('shadow-detection-group-by-account'));
        const header = screen.getByTestId(`shadow-detection-group-account-${payer}-spend-has-paid`);
        expect(header).toHaveTextContent('Has paid');
        expect(header.previousElementSibling).toHaveTextContent('Spending now');
      });
    });

    it('orders single detections the same way when nothing is grouped', () => {
      show(urgentList());
      fireEvent.click(screen.getByTestId('shadow-detection-group-by-none'));
      expect(shown().slice(0, 4)).toEqual(ids(spendingAbuse, abuse, oldSync, spendingDoubt));
    });
  });

  it('reviews a closed case from its first unreviewed detection in the shown order', async () => {
    show(caseList({ data: [loner, { ...a1, verdict: 'legitimate_human' }, core, b1, sync] }));
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(screen.getByTestId(testId)).getByRole('button', { name: 'Review' }));
    const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
    expect(within(dialog).getByText(core.summary)).toBeTruthy();
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
  });

  it('offers no review on a case with nothing left to review', () => {
    m.search = { detectionVerdict: 'all' };
    show(list({ data: [core, a1].map(row => ({ ...row, verdict: 'confirmed_abuse' as const })) }));
    expect(within(screen.getByTestId(testId)).queryByRole('button', { name: 'Review' })).toBeNull();
  });

  it('opens and closes on a click anywhere on its row, but not on a control', () => {
    show();
    fireEvent.click(reason());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(reason());
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens a detection row in place without opening its review', () => {
    show();
    const button = screen.getByTestId(`shadow-detection-details-btn-${loner.id}`);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-controls', screen.getByTestId(`shadow-detection-details-${loner.id}`).id);
    expect(screen.queryByTestId('shadow-detection-verdict-dialog')).toBeNull();
    fireEvent.click(button);
    expect(screen.queryByTestId(`shadow-detection-details-${loner.id}`)).toBeNull();
  });

  it('adds up the credits and spending of a row that names several accounts', async () => {
    const spent = { credits: 40, organizationCredits: 0 };
    show(
      caseList({
        data: [core],
        accounts: [account(A, 5), account(B, 10), account(C, 1, 'suspended')],
        spendingNow: [
          { ...spent, detectionId: CORE, userId: A },
          { ...spent, detectionId: CORE, userId: C },
        ],
      })
    );
    expect(screen.getByTestId(`shadow-detection-credits-${CORE}`)).toHaveTextContent('16');
    expect(screen.getByTestId(`shadow-detection-suspended-${CORE}`)).toHaveTextContent('1 suspended');
    fireEvent.mouseOver(screen.getByTestId(`shadow-detection-credits-${CORE}-spending-now`));
    expect((await screen.findByRole('tooltip')).textContent).toBe(
      '1 of 2 accounts used 40 credits after this detection. 1 suspended account is not counted.'
    );
  });

  it('says how the listed cases relate to the waiting detections, only while the list shows them all', () => {
    const line = () => screen.queryByTestId('shadow-detection-waiting-line');
    const { unmount } = show();
    expect(line()?.textContent).toBe('2 cases, from 5 detections waiting for a verdict');
    fireEvent.click(screen.getByTestId('shadow-detection-group-by-none'));
    expect(line()).toBeNull();
    unmount();
    const cut = show(caseList({ truncated: true }));
    expect(line()).toBeNull();
    cut.unmount();
    m.search = { detectionDetector: 'accountCampaign' };
    show();
    expect(line()).toBeNull();
  });

  it('selects and grades detections inside an open case', async () => {
    m.bulkMutateAsync.mockResolvedValue({ graded: [a1, core], conflicts: [], missing: [], failed: [] });
    show();
    fireEvent.click(toggle());
    for (const id of [a1.id, CORE]) {
      fireEvent.click(within(screen.getByTestId(`admin-table-select-${id}`)).getByRole('checkbox'));
    }
    expect(screen.getByTestId('admin-bulk-action-bar')).toHaveTextContent('2 selected');
    fireEvent.click(screen.getByTestId('shadow-detection-bulk-grade-btn'));
    const dialog = screen.getByTestId('shadow-detection-bulk-verdict-dialog');
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-confirmed_abuse'));
    fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-reason-input-preset-0'));
    fireEvent.click(within(dialog).getByTestId('shadow-detection-bulk-verdict-dialog-confirm-btn'));
    await waitFor(() =>
      expect(m.bulkMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [
            { id: a1.id, expectedRevision: 4 },
            { id: CORE, expectedRevision: 4 },
          ],
        })
      )
    );
  });

  it('follows the shown order to the next unreviewed detection and opens the collapsed case it is in', async () => {
    // Two cases: grading the last open one of the first goes on into the second, still collapsed.
    const [E, F] = ['6', '7'].map(char => char.repeat(24));
    const OLDER = 'c2'.padEnd(24, '0');
    const older = detection({
      id: OLDER,
      detector: 'completionSynchrony',
      summary: 'An older pair',
      userIds: [E, F],
      detectedAt: '2026-10-20T10:00:00.000Z',
    });
    const graded = ['f1', 'f2'].map(id =>
      single(id, E, { verdict: 'legitimate_human', detectedAt: '2026-10-19T10:00:00.000Z' })
    );
    m.search = { detectionVerdict: 'all' };
    m.mutateAsync.mockResolvedValue({ status: 'recorded', item: { ...a1, verdict: 'legitimate_human' } });
    show(list({ data: [...graded, older, a1, { ...core, verdict: 'legitimate_human' }] }));
    fireEvent.click(toggle());
    const olderToggle = () => screen.getByTestId(`detection-case-${OLDER}-toggle-btn`);
    expect(olderToggle()).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(screen.getByTestId(`shadow-detection-grade-btn-${a1.id}`));
    const dialog = await screen.findByTestId('shadow-detection-verdict-dialog');
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-option-legitimate_human'));
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-reason-input-preset-0'));
    fireEvent.click(within(dialog).getByTestId('shadow-detection-verdict-dialog-secondary-btn'));

    await waitFor(() =>
      expect(within(screen.getByTestId('shadow-detection-verdict-dialog')).getByText('An older pair')).toBeTruthy()
    );
    // The next one is third in its case, past the two a case lists at first.
    expect(screen.getByTestId(`shadow-detection-row-${OLDER}`)).toBeTruthy();
    expect(olderToggle()).toHaveAttribute('aria-expanded', 'true');
  });

  it('stays open when a refresh drops the detection the case was built on', () => {
    const { rerender } = show();
    fireEvent.click(toggle());
    m.useShadowDetections.mockReturnValue(queryResult(caseList({ data: [a1, b1, sync] })));
    rerender(
      <CssVarsProvider theme={appTheme}>
        <ShadowDetectionsTab />
      </CssVarsProvider>
    );
    expect(screen.getByTestId(`detection-case-${SYNC}-toggle-btn`)).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows an ordinary list when nothing forms a case', () => {
    show(list({ data: [a1, b1] }));
    expect(screen.queryAllByTestId(/^detection-case-/)).toEqual([]);
    expect(rowOrder()).toEqual([a1.id, b1.id]);
  });
});
