import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
// The link needs a router context these tests do not mount; lakePage/OpenLakePageLink.test.tsx covers it.
vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettings: () => ({ getSetting: (_key: string, fallback = '') => fallback }),
}));
vi.mock('@client/app/components/DataLakeWizard/lakePage/OpenLakePageLink', () => ({
  default: ({ testId }: { testId: string }) => <a data-testid={testId}>Open page</a>,
}));
vi.mock('@client/app/components/DataLakeWizard/lakePage/PlatformLakeSection', () => ({
  PlatformLakeSection: () => null,
}));
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { toast } from 'sonner';
import { getThemeConfig } from '@client/app/utils/themes';
import { DataLakeSettingsModal } from './DataLakeSettingsModal';

const updateMutate = vi.fn();
const visibilityMutate = vi.fn();
const warn = vi.fn();

// Steady state for the tests that don't care about spend: no data, not loading, not forbidden.
// The spend-tab suite below overrides this per test via useDataLakeSpendMock.
const useDataLakeSpendMock = vi.fn((..._args: unknown[]) => ({
  data: undefined,
  isLoading: false,
  isFetching: false,
  isForbidden: false,
  error: null,
  refetch: vi.fn(),
}));

// Steady state for the tests that don't care about the history tab. The history suite below
// overrides it per test.
const useLakeConfigHistoryMock = vi.fn((..._args: unknown[]) => ({
  data: undefined,
  isLoading: false,
  isFetching: false,
  isForbidden: false,
  error: null,
  refetch: vi.fn(),
}));
// Steady state for the tests that don't care about the acquisition queue: an empty queue. The
// proposals suite below overrides it per test.
const useDataLakeProposalsMock = vi.fn((..._args: unknown[]) => ({
  data: [] as unknown[],
  isLoading: false,
  isForbidden: false,
  error: null,
}));
const reviewProposalMutate = vi.fn();

// Steady state for the tests that don't care about the research tab: a manager with no saved
// configuration yet and no run history. The research suite below overrides these per test.
const useDataLakeResearchConfigsMock = vi.fn((..._args: unknown[]) => ({
  data: [] as unknown[],
  isLoading: false,
  isForbidden: false,
  error: null,
}));
const useDataLakeResearchRunsMock = vi.fn((..._args: unknown[]) => ({
  data: [] as unknown[],
  isLoading: false,
  isForbidden: false,
  error: null,
}));
const startResearchRunMutate = vi.fn();

// Steady state for tests that don't exercise the "Test this lake" picker: two reachable lakes,
// loaded. The Test-scope suite below overrides this per test.
type MockPickerLake = { id: string; name: string; datalakeTag: string; isOwn?: boolean };
const useGetDataLakesMock = vi.fn((..._args: unknown[]) => ({
  data: [
    { id: 'lake-1', name: 'Test Lake', datalakeTag: 'datalake:test-lake' },
    { id: 'lake-2', name: 'Open Lake', datalakeTag: 'datalake:open-lake' },
  ] as MockPickerLake[],
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));

vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useImproveResearchQuery: () => ({ mutate: vi.fn(), isPending: false }),
  useSuggestResearchSites: () => ({ mutate: vi.fn(), isPending: false }),
  researchAssistErrorText: () => 'error',
  useUpdateDataLake: () => ({ mutate: updateMutate, isPending: false }),
  useSetLakeVisibility: () => ({ mutate: visibilityMutate, isPending: false }),
  serverRefusalMessage: (e: unknown) => (e instanceof Error ? e.message : undefined),
  useDataLakeSpend: (...args: unknown[]) => useDataLakeSpendMock(...args),
  useLakeConfigHistory: (...args: unknown[]) => useLakeConfigHistoryMock(...args),
  useUndoLakeConfigChange: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
  useDataLakeProposals: (...args: unknown[]) => useDataLakeProposalsMock(...args),
  useReviewDataLakeProposal: () => ({ mutate: reviewProposalMutate, isPending: false, variables: undefined }),
  useLakeProposalHostCounts: () => ({ data: undefined }),
  useMoveResearchSite: () => ({ mutate: vi.fn(), isPending: false }),
  useGetDataLakes: (...args: unknown[]) => useGetDataLakesMock(...args),
  useGetDataLakesWithRetrievability: (...args: unknown[]) => useGetDataLakesMock(...args),
  // The research tab (#1682). Mocked here rather than in its own file because the modal
  // value-imports every one of these at module load - a missing export throws before a single
  // assertion runs, whether or not the test touches that tab.
  useDataLakeResearchConfigs: (...args: unknown[]) => useDataLakeResearchConfigsMock(...args),
  useDataLakeResearchRuns: (...args: unknown[]) => useDataLakeResearchRunsMock(...args),
  useCreateDataLakeResearchConfig: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn().mockResolvedValue(undefined),
    isPending: false,
    variables: undefined,
  }),
  useUpdateDataLakeResearchConfig: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn().mockResolvedValue(undefined),
    isPending: false,
    variables: undefined,
  }),
  useDeleteDataLakeResearchConfig: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
  useStartDataLakeResearchRun: () => ({ mutate: startResearchRunMutate, isPending: false, variables: undefined }),
}));

// Only the model list this tab offers as relevance judges; the modal filters it to text models.
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: [] }) }));

const startChatWithLakesMock = vi.fn();
vi.mock('@client/app/hooks/useStartChatWithLake', () => ({
  useStartChatWithLakes: () => startChatWithLakesMock,
}));

// The picker's options come from an async react-query hook. Mock it so the modal renders
// without a QueryClientProvider, and so each test can control the two states that matter:
// options not-yet-arrived (data undefined, isLoading true) vs loaded. The seed/read-back bug
// lives entirely in that timing, so the mock IS the seam under test.
type MockActivatable = { promptId: string; name: string; description: string };
const activatableState = vi.hoisted(() => ({
  prompts: undefined as { promptId: string; name: string; description: string }[] | undefined,
  loading: false,
  error: false,
}));
vi.mock('@client/app/hooks/data/useActivatablePrompts', () => ({
  useActivatablePrompts: () => ({
    data: activatableState.prompts,
    isLoading: activatableState.loading,
    isError: activatableState.error,
  }),
}));

const TRIAGE_ROUTER: MockActivatable = {
  promptId: 'triage_router',
  name: 'Triage Router',
  description: 'Grounding-first routing prompt.',
};

// The settings modal derives org-visibility state from the account switcher (useAccounts),
// which internally uses react-query - stub it so these clear-tag tests don't need a
// QueryClientProvider. No org / no selection -> the Organization toggle is simply disabled,
// which is irrelevant to the access-gate assertions below.
const accountsState = vi.hoisted(() => ({
  value: { accounts: [] as unknown[], selectedAccount: null as unknown },
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useAccounts: () => accountsState.value,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: (...a: unknown[]) => warn(...a) },
}));

// Platform lake-memory flag: on by default so the toggle's helper text describes the feature
// rather than "disabled platform-wide" - the platform-off suite below overrides it per test.
const lakeMemoryPlatformEnabled = vi.fn(() => true);
const lakeFollowEnabled = vi.fn(() => false);
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (features: string[]) =>
    Object.fromEntries(
      features.map(f => [
        f,
        f === 'EnableLakeMemory' ? lakeMemoryPlatformEnabled() : f === 'EnableLakeFollow' ? lakeFollowEnabled() : false,
      ])
    ),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// Paste, not type: every keystroke re-renders the whole modal, and no test here is about per-key behaviour.
const typeIn = async (user: ReturnType<typeof userEvent.setup>, el: Element, text: string) => {
  await user.click(el);
  await user.paste(text);
};

// Steady state for the tests that don't care about the picker: allowlist loaded, router present.
// The preferred-prompt suite below overrides these per test to exercise the load-timing edges.
beforeEach(() => {
  accountsState.value = { accounts: [], selectedAccount: null };
  activatableState.prompts = [TRIAGE_ROUTER];
  activatableState.loading = false;
  activatableState.error = false;
  startChatWithLakesMock.mockReset();
  useGetDataLakesMock.mockClear();
  useGetDataLakesMock.mockReturnValue({
    data: [
      { id: 'lake-1', name: 'Test Lake', datalakeTag: 'datalake:test-lake' },
      { id: 'lake-2', name: 'Open Lake', datalakeTag: 'datalake:open-lake' },
    ],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  });
  useDataLakeSpendMock.mockClear();
  useDataLakeSpendMock.mockReturnValue({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isForbidden: false,
    error: null,
    refetch: vi.fn(),
  });
  useLakeConfigHistoryMock.mockClear();
  useLakeConfigHistoryMock.mockReturnValue({
    data: undefined,
    isLoading: false,
    isFetching: false,
    isForbidden: false,
    error: null,
    refetch: vi.fn(),
  });
});

const gatedLake = {
  id: 'lake-1',
  name: 'Test Lake',
  description: 'desc',
  requiredUserTag: 'Opti',
  requiredEntitlement: '',
  organizationId: '',
  isPublic: false,
  systemPrompt: '',
  preferredSystemPromptId: '',
  groundingMode: 'retrieve' as const,
  origin: 'curated' as const,
  requiredPassageTokenTarget: null,
  lakeMemoryEnabled: false,
  injectPromptForReaders: false,
  canManage: true,
  isOwn: true,
};

const openLake = {
  id: 'lake-2',
  name: 'Open Lake',
  description: 'desc',
  requiredUserTag: '',
  requiredEntitlement: '',
  organizationId: '',
  isPublic: false,
  systemPrompt: '',
  preferredSystemPromptId: '',
  groundingMode: 'retrieve' as const,
  origin: 'curated' as const,
  requiredPassageTokenTarget: null,
  lakeMemoryEnabled: false,
  injectPromptForReaders: false,
  canManage: true,
  isOwn: true,
};

const entitlementGatedLake = {
  id: 'lake-3',
  name: 'Entitled Lake',
  description: 'desc',
  requiredUserTag: '',
  requiredEntitlement: 'product:pro',
  organizationId: '',
  isPublic: false,
  systemPrompt: '',
  preferredSystemPromptId: '',
  groundingMode: 'retrieve' as const,
  origin: 'curated' as const,
  requiredPassageTokenTarget: null,
  lakeMemoryEnabled: false,
  injectPromptForReaders: false,
  canManage: true,
  isOwn: true,
};

describe('DataLakeSettingsModal - open page link', () => {
  it('renders the link by default and omits it when showOpenPageLink is false', () => {
    const { rerender } = render(
      <Wrapper>
        <DataLakeSettingsModal lake={gatedLake} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.getByTestId('datalake-settings-open-page-btn')).toBeInTheDocument();

    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={gatedLake} onClose={vi.fn()} showOpenPageLink={false} />
      </Wrapper>
    );
    expect(screen.queryByTestId('datalake-settings-open-page-btn')).toBeNull();
  });
});

describe('DataLakeSettingsModal \u2014 clearing an access gate', () => {
  beforeEach(() => {
    updateMutate.mockReset();
    warn.mockReset();
  });

  it('sends the empty clear-sentinel when the tag is blanked', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={gatedLake} onClose={onClose} />
      </Wrapper>
    );

    await user.clear(screen.getByPlaceholderText('e.g. LegalTeam'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    // '' is what tells the backend to remove the gate - omitting the field would be
    // "leave unchanged", which is what made a mis-gated lake unfixable.
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ id: 'lake-1', requiredUserTag: '' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('sends the empty clear-sentinel when the entitlement is blanked', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={entitlementGatedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.clear(screen.getByPlaceholderText('e.g. product:pro'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    // Same sentinel contract as the tag gate - '' clears, an omitted field would leave it unchanged.
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ id: 'lake-3', requiredEntitlement: '' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns in-form what clearing the gate leaves the lake reachable by', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={gatedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-usertag-help')).toHaveTextContent(/must hold this tag/i);
    await user.clear(screen.getByPlaceholderText('e.g. LegalTeam'));
    expect(screen.getByTestId('datalake-settings-usertag-help')).toHaveTextContent(
      /removes the \u201COpti\u201D gate/i
    );
    expect(screen.getByTestId('datalake-settings-usertag-help')).toHaveTextContent(/follows Visibility/i);
  });

  it('clears the tag alongside another change in one save', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={gatedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.clear(screen.getByPlaceholderText('e.g. LegalTeam'));
    const nameInput = screen.getByTestId('datalake-settings-name').querySelector('input')!;
    await user.clear(nameInput);
    await typeIn(user, nameInput, 'Renamed Lake');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ name: 'Renamed Lake', requiredUserTag: '' });
  });

  it('preserves an untouched gate on save', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={gatedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    // A no-change Save closes without a PUT, so make an unrelated edit to reach the request.
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ requiredUserTag: 'Opti' });
  });
});

describe('DataLakeSettingsModal - visibility applies on Save', () => {
  const publicLake = { ...openLake, isPublic: true };

  beforeEach(() => {
    visibilityMutate.mockReset();
    updateMutate.mockReset();
    vi.mocked(toast.success).mockClear();
  });

  it('disables the Public option for a gated lake and shows the reason inline', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={gatedLake} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.getByRole('radio', { name: 'Public' })).toBeDisabled();
    expect(screen.getByText(/has an access gate, so it can't be made public/)).toBeInTheDocument();
  });

  it('disables Public with the gate reason once an access tag is typed on an ungated lake', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.getByRole('radio', { name: 'Public' })).not.toBeDisabled();
    await user.type(within(screen.getByTestId('datalake-settings-usertag')).getByRole('textbox'), 'Opti');
    expect(screen.getByRole('radio', { name: 'Public' })).toBeDisabled();
    expect(screen.getByText(/has an access gate, so it can't be made public/)).toBeInTheDocument();
  });

  it('Public then a typed tag then Save posts nothing and shows the reason', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Public' }));
    await user.type(within(screen.getByTestId('datalake-settings-usertag')).getByRole('textbox'), 'Opti');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).not.toHaveBeenCalled();
    expect(visibilityMutate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('datalake-publish-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-visibility-error')).toHaveTextContent(/has an access gate/);
  });

  it('puts Visibility directly under Name and Description', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );
    const description = screen.getByTestId('datalake-settings-description');
    const visibility = screen.getByTestId('datalake-settings-visibility');
    const accessTag = screen.getByTestId('datalake-settings-usertag');
    expect(description.compareDocumentPosition(visibility) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(visibility.compareDocumentPosition(accessTag) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('posts nothing when a radio is selected', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Public' }));

    expect(visibilityMutate).not.toHaveBeenCalled();
    expect(updateMutate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('datalake-publish-confirm')).toBeNull();
  });

  it('posts a visibility-only change once on Save, without a settings PATCH', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={publicLake} onClose={vi.fn()} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Private' }));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(visibilityMutate).toHaveBeenCalledTimes(1);
    expect(visibilityMutate.mock.calls[0][0]).toMatchObject({ id: 'lake-2', visibility: 'private' });
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it('closes after a visibility-only change succeeds', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={publicLake} onClose={onClose} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Private' }));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));
    act(() => visibilityMutate.mock.calls[0][1].onSuccess());

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('Public then Save opens the confirm, and Confirm posts once', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Public' }));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(visibilityMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-publish-confirm')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-publish-confirm-discover-note')).toBeNull();

    await user.click(screen.getByTestId('datalake-publish-confirm-btn'));
    expect(visibilityMutate).toHaveBeenCalledTimes(1);
    expect(visibilityMutate.mock.calls[0][0]).toMatchObject({ id: 'lake-2', visibility: 'public' });
  });

  it('with lake follow on, the confirm says people can find and follow the lake', async () => {
    lakeFollowEnabled.mockReturnValue(true);
    try {
      const user = userEvent.setup({ delay: null });
      render(
        <Wrapper>
          <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
        </Wrapper>
      );
      await user.click(screen.getByRole('radio', { name: 'Public' }));
      await user.click(screen.getByTestId('datalake-settings-save-btn'));
      expect(screen.getByTestId('datalake-publish-confirm-discover-note')).toHaveTextContent(
        'People can find it in Discover and follow it.'
      );
      expect(screen.getByTestId('datalake-publish-confirm-discover-note')).toHaveTextContent(
        'Its Discover card also shows up to three of its trusted research sites.'
      );
    } finally {
      lakeFollowEnabled.mockReturnValue(false);
    }
  });

  it('cancelling the confirm posts nothing and leaves Save enabled', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Public' }));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));
    const confirm = screen.getByTestId('datalake-publish-confirm');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));

    expect(visibilityMutate).not.toHaveBeenCalled();
    expect(updateMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'Public' })).toBeChecked();
  });

  it('going public with a settings change PATCHes first, then posts visibility', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Public' }));
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));
    await user.click(screen.getByTestId('datalake-publish-confirm-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(visibilityMutate).not.toHaveBeenCalled();
    act(() => updateMutate.mock.calls[0][1].onSuccess());

    expect(visibilityMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.invocationCallOrder[0]).toBeLessThan(visibilityMutate.mock.invocationCallOrder[0]);
  });

  it('leaving public with a settings change posts visibility first, then PATCHes', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={publicLake} onClose={vi.fn()} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Private' }));
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(visibilityMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate).not.toHaveBeenCalled();
    act(() => visibilityMutate.mock.calls[0][1].onSuccess());

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(visibilityMutate.mock.invocationCallOrder[0]).toBeLessThan(updateMutate.mock.invocationCallOrder[0]);
  });

  it('keeps the modal open and the PATCH unsent when leaving public is refused', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={publicLake} onClose={onClose} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Private' }));
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));
    act(() => visibilityMutate.mock.calls[0][1].onError(new Error('Not allowed.')));

    expect(screen.getByTestId('datalake-settings-visibility-error')).toHaveTextContent('Not allowed.');
    expect(updateMutate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the modal open with the reason inline when going public is refused after the PATCH', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={onClose} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Public' }));
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));
    await user.click(screen.getByTestId('datalake-publish-confirm-btn'));
    act(() => updateMutate.mock.calls[0][1].onSuccess());
    act(() => visibilityMutate.mock.calls[0][1].onError(new Error('Clear the gate first.')));

    expect(screen.getByTestId('datalake-settings-visibility-error')).toHaveTextContent('Clear the gate first.');
    expect(toast.success).toHaveBeenCalledWith('Data lake updated. Visibility was not changed.');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Cancel discards a visibility draft without posting', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={onClose} />
      </Wrapper>
    );
    await user.click(screen.getByRole('radio', { name: 'Public' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(visibilityMutate).not.toHaveBeenCalled();
  });
});

describe('DataLakeSettingsModal \u2014 per-lake system prompt', () => {
  const promptedLake = { ...openLake, id: 'lake-4', systemPrompt: 'Always cite the source file.' };
  // What a NON-EDITOR receives: canManage false. The prompt text is carried here deliberately -
  // the server withholds it (listDataLakes only sends it to editors), so this fixture is the
  // belt-and-braces case, asserting the UI would not render the wording even if it arrived.
  const readOnlyLake = {
    ...openLake,
    id: 'lake-5',
    name: 'Shared Lake',
    isPublic: true,
    systemPrompt: 'INTERNAL-ONLY-PROMPT-TEXT',
    canManage: false,
  };

  beforeEach(() => {
    updateMutate.mockReset();
  });

  it('seeds the field from the lake and sends the trimmed value on save', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={promptedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    const textarea = screen.getByTestId('datalake-systemprompt-input').querySelector('textarea')!;
    expect(textarea).toHaveValue('Always cite the source file.');

    await user.clear(textarea);
    await typeIn(user, textarea, '  Answer only from these documents.  ');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({
      id: 'lake-4',
      systemPrompt: 'Answer only from these documents.',
    });
  });

  it('sends the empty clear-sentinel when an editor blanks the prompt', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={promptedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.clear(screen.getByTestId('datalake-systemprompt-input').querySelector('textarea')!);
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    // '' unsets the prompt; omitting the field would mean "leave unchanged".
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ systemPrompt: '' });
  });

  // One render for every clause of the help copy; each block below is its own contract.
  it('help copy: org prompt wins, editors-only text, the admitted audience, retrieval-scoped firing', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={promptedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    const help = screen.getByTestId('datalake-systemprompt-help');
    expect(help).toHaveTextContent(/organization's prompt stays authoritative/i);
    expect(help).toHaveTextContent(/only people who can manage this lake can read this text/i);

    // Mirrors getDataLakePrompts' trust rule. The two halves have to move together: the copy is
    // the only place a lake editor is told who their prompt reaches, so a widened gate with stale
    // copy understates it and a narrowed one promises reach that never happens.
    //
    // Phrased as HOLDING a grant, not as the reader having issued one: today's only producers are
    // createDataLake's self-grant and transferLakeOwnership, so no path lets this reader appoint
    // anyone. The wording stays true when the member-management write path lands.
    expect(help).toHaveTextContent(/anyone holding an owner or curator grant on this lake/i);
    // Since injectPromptForReaders (#reader opt-in): readers by tag/entitlement/reader-grant are
    // named as NOT reached by default, but the copy now also points at the opt-in toggle rather
    // than stating a flat exclusion.
    expect(help).toHaveTextContent(
      /users given read-only access by tag or entitlement don't get them unless you turn on "apply to readers"\. users with only a reader grant never get them/i
    );

    // The two halves of the real contract: fires on retrieval turns, never otherwise.
    expect(help).toHaveTextContent(/pull content from this lake/i);
    expect(help).toHaveTextContent(/never on turns that don't use it/i);
    // The old always-on wording must not come back.
    expect(help).not.toHaveTextContent(/not only when the lake is used/i);
  });

  // A user who can only READ a shared/public lake must never
  // see the wording of its prompt, only its effect on answers.
  it('NEVER shows the prompt to a non-editor on a shared/public lake', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readOnlyLake} onClose={vi.fn()} />
      </Wrapper>
    );

    // The modal itself opened (so this is a real negative, not an unrendered tree).
    expect(screen.getByTestId('datalake-settings-modal')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-systemprompt-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-systemprompt-help')).not.toBeInTheDocument();
    expect(screen.queryByText(/System prompt/i)).not.toBeInTheDocument();
    // The wording must appear nowhere in the rendered modal - not in a form control either.
    // Read the live values, not a [value=...] attribute selector: React sets a textarea's value
    // as a DOM property, so an attribute match would be null whether or not the field rendered.
    expect(screen.getByTestId('datalake-settings-modal').textContent).not.toMatch(/INTERNAL-ONLY-PROMPT-TEXT/);
    const fieldValues = [
      ...Array.from(document.querySelectorAll('textarea')).map(el => el.value),
      ...Array.from(document.querySelectorAll('input')).map(el => el.value),
    ];
    expect(fieldValues).not.toContain('INTERNAL-ONLY-PROMPT-TEXT');
  });

  it('omits systemPrompt from a non-editor save, so it cannot wipe an unseen prompt', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readOnlyLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('systemPrompt');
  });

  // EditableLake types systemPrompt as a required string, but that's a caller contract, not
  // a runtime guarantee - a caller that forgets to normalize a server response missing this
  // field would otherwise hand the modal `undefined` here. Pins the fallback, not just the
  // typical '' case: without it, the character-count helper text below crashes on `.trim()`.
  it("seeds an empty field when the lake's systemPrompt is missing, without rendering 'undefined'", () => {
    const lakeWithoutPrompt = { ...promptedLake, systemPrompt: undefined as unknown as string };
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={lakeWithoutPrompt} onClose={vi.fn()} />
      </Wrapper>
    );

    const textarea = screen.getByTestId('datalake-systemprompt-input').querySelector('textarea')!;
    expect(textarea).toHaveValue('');
  });
});

describe('DataLakeSettingsModal \u2014 preferred prompt binding', () => {
  const boundLake = { ...openLake, id: 'lake-6', preferredSystemPromptId: 'triage_router' };

  beforeEach(() => {
    updateMutate.mockReset();
  });

  // The data-loss regression: the bound prompt's <Option> comes from an async allowlist, so on the
  // first Settings-open it is not in the DOM yet. A controlled Joy Select with no option matching
  // its value resolves the value to '' and fires onChange, so a Save that never touched the picker
  // used to silently clear the binding. Preservation is now proven by OMISSION: an unchanged value
  // is left out of the payload ("leave as-is" server-side), so the binding cannot be cleared. The
  // fallback <Option> keeps the Select from resetting the value to '' (which would look changed).
  it('preserves the bound prompt on save when the allowlist has not loaded yet', async () => {
    activatableState.prompts = undefined;
    activatableState.loading = true;
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={boundLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('preferredSystemPromptId');
  });

  it('omits an unchanged binding on save once the allowlist has loaded', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={boundLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('preferredSystemPromptId');
  });

  // A bound prompt an admin later removed from the allowlist would 400 at the write boundary if
  // re-sent, blocking every OTHER field's save until the editor noticed the picker and chose None.
  // An untouched save must therefore omit the unchanged (now-delisted) id, so name/description/gate
  // still save and the binding is left intact.
  it('does not re-send a now-delisted binding, so other fields still save', async () => {
    activatableState.prompts = [];
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={boundLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ name: 'Open Lake renamed' });
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('preferredSystemPromptId');
  });

  it('sends the empty clear-sentinel when an editor selects None', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={boundLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-preferred-prompt-button'));
    await user.click(screen.getByTestId('datalake-preferred-prompt-none'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    // '' is the deliberate clear here (an editor chose None), as opposed to the accidental ''
    // the first-open bug produced - the value the user actually picked round-trips.
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ preferredSystemPromptId: '' });
  });

  it('binds a prompt when an editor picks one on a None lake', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-preferred-prompt-button'));
    await user.click(screen.getByTestId('datalake-preferred-prompt-triage_router'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate.mock.calls[0][0]).toMatchObject({ preferredSystemPromptId: 'triage_router' });
  });

  // finding 4: a failed allowlist fetch left an unbound editor staring at only "None" with no idea
  // why - the helper text now says the list failed and the existing binding is untouched.
  it('surfaces an error in the helper text when the allowlist fetch fails', () => {
    activatableState.prompts = undefined;
    activatableState.error = true;
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-preferred-prompt-help')).toHaveTextContent(
      /couldn't load the available prompts/i
    );
  });

  it('never sends preferredSystemPromptId from a non-editor save', async () => {
    const readerLake = { ...boundLake, id: 'lake-7', canManage: false };
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('preferredSystemPromptId');
  });
});

describe('DataLakeSettingsModal \u2014 grounding mode', () => {
  // Seeded to a NON-default mode so the seed assertion proves it reads the lake, not the fallback.
  const inlineLake = { ...openLake, id: 'lake-8', groundingMode: 'inline' as const };

  beforeEach(() => {
    updateMutate.mockReset();
  });

  it('renders the select for an editor and seeds it from the lake', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={inlineLake} onClose={vi.fn()} />
      </Wrapper>
    );

    const button = screen.getByTestId('datalake-grounding-mode-button');
    expect(button).toBeInTheDocument();
    // The Joy Select button renders the selected option's label.
    expect(button).toHaveTextContent(/Inline into the prompt/i);
  });

  it('sends the chosen mode when an editor changes it', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-grounding-mode-button'));
    await user.click(screen.getByTestId('datalake-grounding-mode-inline'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ groundingMode: 'inline' });
  });

  it('does not render the select for a non-editor', () => {
    const readerLake = { ...inlineLake, id: 'lake-9', canManage: false };
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    // The modal opened (real negative), but the editor-only control is absent.
    expect(screen.getByTestId('datalake-settings-modal')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-grounding-mode-select')).not.toBeInTheDocument();
    expect(screen.queryByText(/Grounding mode/i)).not.toBeInTheDocument();
  });

  it('never sends groundingMode from a non-editor save', async () => {
    const readerLake = { ...inlineLake, id: 'lake-10', canManage: false };
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('groundingMode');
  });
});

describe('DataLakeSettingsModal - origin', () => {
  // Seeded to the non-default value so the seed assertion proves it reads the lake, not the fallback.
  const connectorFedLake = { ...openLake, id: 'lake-origin-1', origin: 'connector-fed' as const };

  beforeEach(() => {
    updateMutate.mockReset();
  });

  it('renders the select for an editor and seeds it from the lake', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={connectorFedLake} onClose={vi.fn()} />
      </Wrapper>
    );

    const button = screen.getByTestId('datalake-settings-origin-button');
    expect(button).toBeInTheDocument();
    expect(button).toHaveTextContent('Connector-fed');
  });

  it('seeds Curated when the lake carries no origin (pre-existing lake)', () => {
    const { origin: _origin, ...lakeWithoutOrigin } = connectorFedLake;
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={lakeWithoutOrigin} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-origin-button')).toHaveTextContent('Curated');
  });

  it('sends the chosen origin when an editor changes it', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-origin-button'));
    await user.click(screen.getByTestId('datalake-settings-origin-connector-fed'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ origin: 'connector-fed' });
  });

  it('does not render the select for a non-editor', () => {
    const readerLake = { ...connectorFedLake, id: 'lake-origin-2', canManage: false };
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-modal')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-settings-origin-select')).not.toBeInTheDocument();
    expect(screen.queryByText('Origin')).not.toBeInTheDocument();
  });

  it('never sends origin from a non-editor save', async () => {
    const readerLake = { ...connectorFedLake, id: 'lake-origin-3', canManage: false };
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('origin');
  });
});

describe('DataLakeSettingsModal - Spend tab visibility', () => {
  const manageableLake = { ...openLake, id: 'lake-spend-1', embeddingSpendMicroUsd: 0 };
  const readerLake = { ...openLake, id: 'lake-spend-2', canManage: false, embeddingSpendMicroUsd: undefined };

  it('shows no Spend tab when embeddingSpendMicroUsd is absent (non-manager)', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.queryByTestId('datalake-settings-tab-spend')).not.toBeInTheDocument();
  });

  it('does not fetch spend until the tab is actually clicked (lazy)', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(useDataLakeSpendMock).toHaveBeenCalledWith('lake-spend-1', 30, { enabled: false });

    await user.click(screen.getByTestId('datalake-settings-tab-spend'));

    expect(useDataLakeSpendMock).toHaveBeenCalledWith('lake-spend-1', 30, { enabled: true });
  });

  it('removes the tab retroactively on a 403 and shows no error paint', () => {
    useDataLakeSpendMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      isForbidden: true,
      error: { message: 'Forbidden' },
      refetch: vi.fn(),
    });

    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.queryByTestId('datalake-settings-tab-spend')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-spend-error')).not.toBeInTheDocument();
  });

  it('renders the spend panel content once the tab is open', async () => {
    useDataLakeSpendMock.mockReturnValue({
      data: {
        dataLakeId: 'lake-spend-1',
        days: 30,
        embeddingSpendMicroUsd: 5_000_000,
        spendEnabled: true,
        perRunBudgetMicroUsd: 5_000_000,
        perLakeBudgetMicroUsd: 100_000_000,
        perPeriodBudgetMicroUsd: 50_000_000,
        periodHours: 24,
        tierMultiplier: 1,
        ledger: {
          overTime: [],
          byMember: [],
          byModel: [
            { provider: 'openai', model: 'text-embedding-3-small', requests: 3, cogsUsd: 5, creditsCharged: 0 },
          ],
          byFeature: [],
          totals: { requests: 3, cogsUsd: 5, creditsCharged: 0 },
        },
        researchLifetimeUsd: 0,
      },
      isLoading: false,
      isFetching: false,
      isForbidden: false,
      error: null,
      refetch: vi.fn(),
    });
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-spend'));

    expect(screen.getByTestId('datalake-spend-panel')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-spend-summary')).toHaveTextContent('$5.00 lifetime');
  });

  it('hides the Settings form Save/Cancel actions while the Spend tab is open (nothing to save there)', async () => {
    useDataLakeSpendMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      isForbidden: false,
      error: null,
      refetch: vi.fn(),
    });
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-save-btn')).toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-settings-tab-spend'));
    expect(screen.queryByTestId('datalake-settings-save-btn')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-settings-tab-settings'));
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeInTheDocument();
  });
});

describe('DataLakeSettingsModal - History tab', () => {
  const managerLake = { ...openLake, id: 'lake-hist-1', canManage: true };
  const readerLake = { ...openLake, id: 'lake-hist-2', canManage: false, embeddingSpendMicroUsd: undefined };

  const historyView = {
    lakeId: 'lake-hist-1',
    lakeName: 'Open Lake',
    truncated: false,
    generatedAt: new Date('2026-08-18T12:00:00Z'),
    entries: [
      {
        eventId: 'evt-1',
        changedAt: new Date('2026-08-17T10:30:00Z'),
        principalKind: 'user' as const,
        principalId: '000000000000000000000001',
        principalName: 'Ada Lovelace',
        manageRung: 'grant-owner' as const,
        action: 'update' as const,
        changes: [{ field: 'name' as const, kind: 'literal' as const, before: 'Old', after: 'New' }],
      },
    ],
  };

  it('shows NO History tab to a non-manager - the history is editor-only, like the fields it describes', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.queryByTestId('datalake-settings-tab-history')).not.toBeInTheDocument();
  });

  it('does not fetch the history until the tab is actually clicked (lazy)', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={managerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(useLakeConfigHistoryMock).toHaveBeenCalledWith('lake-hist-1', false);

    await user.click(screen.getByTestId('datalake-settings-tab-history'));

    expect(useLakeConfigHistoryMock).toHaveBeenCalledWith('lake-hist-1', true);
  });

  it('removes the tab retroactively on a 403 and shows no error paint', () => {
    useLakeConfigHistoryMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      isForbidden: true,
      error: { message: 'Forbidden' },
      refetch: vi.fn(),
    });

    render(
      <Wrapper>
        <DataLakeSettingsModal lake={managerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.queryByTestId('datalake-settings-tab-history')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-config-history-error')).not.toBeInTheDocument();
  });

  it('renders the recorded changes once the tab is open', async () => {
    const user = userEvent.setup({ delay: null });
    useLakeConfigHistoryMock.mockReturnValue({
      data: historyView,
      isLoading: false,
      isFetching: false,
      isForbidden: false,
      error: null,
      refetch: vi.fn(),
    });

    render(
      <Wrapper>
        <DataLakeSettingsModal lake={managerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-history'));

    expect(screen.getByTestId('datalake-config-history-table')).toBeInTheDocument();
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('Old -> New')).toBeInTheDocument();
  });

  it('hides Save/Cancel on the read-only History tab, and restores them on Settings', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={managerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-history'));
    expect(screen.queryByTestId('datalake-settings-save-btn')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-settings-tab-settings'));
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeInTheDocument();
  });
});

// An EXPLICIT target is the sole trigger for convergence (isConvergeablePolicy), so without a
// control for it the whole feature is unreachable from the app - which is how it shipped to QA.

describe('DataLakeSettingsModal - required passage size', () => {
  beforeEach(() => {
    updateMutate.mockReset();
    warn.mockReset();
  });

  it('adopts an explicit target, which is what makes the lake convergeable', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-passage-target-input'), '512');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate.mock.calls[0][0]).toMatchObject({ id: 'lake-2', requiredPassageTokenTarget: 512 });
  });

  // null is the server's CLEAR sentinel, and going back to inheriting is what turns convergence off
  // for a lake - so a blank field must send it rather than omit the key ("leave unchanged").
  it('sends null when the field is blanked, returning the lake to the inherited default', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, requiredPassageTokenTarget: 512 }} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.clear(screen.getByTestId('datalake-passage-target-input'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate.mock.calls[0][0]).toMatchObject({ requiredPassageTokenTarget: null });
  });

  // Checked against the same bounds the request schema enforces: a 400 would reject the WHOLE
  // request, losing the name/description/gate edits sent alongside it.
  it('refuses to save an out-of-range target rather than losing the rest of the form to a 400', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-passage-target-input'), '99999');

    // Save is disabled rather than allowed-then-rejected, so the correction happens before the
    // request that would have thrown the rest of the form away.
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeDisabled();
    expect(screen.getByTestId('datalake-passage-target-help').textContent).toContain('between 64 and 1500');
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

describe('DataLakeSettingsModal - Proposals tab visibility', () => {
  const manageableLake = { ...openLake, id: 'lake-prop-1' };
  const readerLake = { ...openLake, id: 'lake-prop-2', canManage: false };

  const queued = (over: Record<string, unknown> = {}) =>
    ({
      id: 'prop-1',
      dataLakeId: 'lake-prop-1',
      status: 'pending',
      sourceUrl: 'https://example.com/report',
      canonicalSourceKey: 'https://example.com/report',
      title: 'Quarterly report',
      proposedTags: [],
      provenance: { producer: 'research_run', retrievedAt: new Date('2026-08-01') },
      ...over,
    }) as never;

  const withQueue = (proposals: unknown[], over: Record<string, unknown> = {}) =>
    useDataLakeProposalsMock.mockReturnValue({
      data: proposals,
      isLoading: false,
      isForbidden: false,
      error: null,
      ...over,
    });

  beforeEach(() => {
    useDataLakeProposalsMock.mockClear();
    reviewProposalMutate.mockClear();
    withQueue([]);
  });

  // The Research tab says its results land "in the Proposals queue", so the queue must be findable
  // before the first proposal exists.
  it('shows the tab to a manager while the queue is empty, with a pointer to how proposals arrive', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-proposals'));

    expect(screen.getByTestId('datalake-settings-tab-proposals')).toHaveTextContent('Proposals (0)');
    expect(screen.getByTestId('datalake-proposals-empty')).toHaveTextContent(/research run/);
    expect(screen.getByTestId('datalake-proposals-empty')).toHaveTextContent(/Research tab/);
  });

  it('shows the tab with a count once something is waiting', () => {
    withQueue([queued(), queued({ id: 'prop-2' })]);
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-tab-proposals')).toHaveTextContent('Proposals (2)');
  });

  // Ruling on the last proposal must not make the tab vanish under the reviewer mid-action.
  it('keeps the tab once the queue empties', () => {
    withQueue([queued()]);
    const { rerender } = render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.getByTestId('datalake-settings-tab-proposals')).toHaveTextContent('Proposals (1)');

    withQueue([]);
    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-tab-proposals')).toHaveTextContent('Proposals (0)');
  });

  it('shows the tab when only declined proposals exist, so they can be restored', () => {
    useDataLakeProposalsMock.mockImplementation(((_id: unknown, status: unknown) => ({
      data: status === 'declined' ? [queued({ status: 'declined' })] : [],
      isLoading: false,
      isForbidden: false,
      error: null,
    })) as never);
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-tab-proposals')).toHaveTextContent('Proposals (0)');
  });

  it('never fetches the queue for a caller who cannot manage the lake', () => {
    withQueue([queued()]);
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(useDataLakeProposalsMock).toHaveBeenCalledWith('lake-prop-2', 'pending', { enabled: false });
    expect(screen.queryByTestId('datalake-settings-tab-proposals')).not.toBeInTheDocument();
  });

  it('removes the tab retroactively on a 403 and shows no error paint', () => {
    withQueue([queued()], { isForbidden: true, error: new Error('403') });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.queryByTestId('datalake-settings-tab-proposals')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-proposals-error')).not.toBeInTheDocument();
  });

  it('records an approval through the review mutation', async () => {
    withQueue([queued()]);
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-proposals'));
    await user.click(screen.getByTestId('datalake-proposal-approve-btn'));

    expect(reviewProposalMutate).toHaveBeenCalledWith({ proposalId: 'prop-1', decision: 'approve' });
  });

  it('hides the Settings form actions while the Proposals tab is open (nothing to save there)', async () => {
    withQueue([queued()]);
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-proposals'));
    expect(screen.queryByTestId('datalake-settings-save-btn')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-settings-tab-settings'));
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeInTheDocument();
  });

  // The held decline is this panel's own state, so an unmount would send it early.
  it('keeps a skipped card in its reason window while the curator visits another tab', async () => {
    withQueue([queued()]);
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-proposals'));
    await user.click(screen.getByTestId('datalake-proposal-decline-btn'));
    await user.click(screen.getByTestId('datalake-settings-tab-settings'));
    await user.click(screen.getByTestId('datalake-settings-tab-proposals'));

    expect(screen.getByTestId('datalake-proposal-skipped')).toBeInTheDocument();
  });
});

describe('DataLakeSettingsModal - Research tab', () => {
  const manageableLake = { ...openLake, id: 'lake-res-1' };
  const readerLake = { ...openLake, id: 'lake-res-2', canManage: false };

  beforeEach(() => {
    useDataLakeResearchConfigsMock.mockClear();
    useDataLakeResearchRunsMock.mockClear();
    startResearchRunMutate.mockClear();
    useDataLakeResearchConfigsMock.mockReturnValue({ data: [], isLoading: false, isForbidden: false, error: null });
    useDataLakeResearchRunsMock.mockReturnValue({ data: [], isLoading: false, isForbidden: false, error: null });
  });

  it('keeps the tab list on one scrollable line so five tabs fit a phone', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-tablist')).toHaveStyle({ overflowX: 'auto', flexWrap: 'nowrap' });
  });

  it('never offers it to a caller who cannot manage the lake, and never reads on their behalf', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.queryByTestId('datalake-settings-tab-research')).not.toBeInTheDocument();
    expect(useDataLakeResearchConfigsMock).toHaveBeenCalledWith('lake-res-2', { enabled: false });
  });

  // The panel is kept mounted for the curators who have the tab, so an offered-tab guard is the
  // only thing keeping a hidden copy of it out of a reader's dialog. Needs a reader who reaches
  // the Tabs at all: strip every tab and the dialog renders the bare settings form instead, which
  // would pass this without the guard.
  it('keeps the panel out of the dialog for a reader who has other tabs', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...readerLake, embeddingSpendMicroUsd: 0 }} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-settings-tab-spend')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-settings-tab-research')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-research-panel')).not.toBeInTheDocument();
  });

  // The whole point of the tab-gated `enabled`: opening the modal must not pay for two reads a
  // manager who came for the Settings form will never look at.
  it('does not read the configurations until the tab is opened', async () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(useDataLakeResearchConfigsMock).toHaveBeenCalledWith('lake-res-1', { enabled: false });
    expect(useDataLakeResearchConfigsMock).not.toHaveBeenCalledWith('lake-res-1', { enabled: true });
    expect(useDataLakeResearchRunsMock).not.toHaveBeenCalledWith('lake-res-1', { enabled: true });

    await userEvent.setup({ delay: null }).click(screen.getByTestId('datalake-settings-tab-research'));

    await waitFor(() => expect(useDataLakeResearchConfigsMock).toHaveBeenCalledWith('lake-res-1', { enabled: true }));
  });

  // The end-to-end wiring check: a tab that renders nothing is the failure mode the diff cannot
  // show, because the panel and the modal each look complete on their own.
  it('renders the panel when the tab is opened', async () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-research-panel')).not.toBeVisible();

    await userEvent.setup({ delay: null }).click(screen.getByTestId('datalake-settings-tab-research'));

    expect(await screen.findByTestId('datalake-research-panel')).toBeVisible();
    expect(screen.getByTestId('datalake-research-empty')).toBeInTheDocument();
  });

  it('starts a run against the lake and the chosen configuration', async () => {
    useDataLakeResearchConfigsMock.mockReturnValue({
      data: [
        {
          id: 'config-1',
          name: 'Weekly sweep',
          query: 'coastal erosion',
          maxResults: 10,
          maxProposals: 5,
          minRelevance: 0.6,
          costCeilingMicroUsd: 250_000,
          trustedDomains: [],
          reviewDomains: [],
          unlistedSources: 'review',
          allowedDomains: [],
          blockedDomains: [],
          proposedTags: [],
        },
      ],
      isLoading: false,
      isForbidden: false,
      error: null,
    });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await userEvent.setup({ delay: null }).click(screen.getByTestId('datalake-settings-tab-research'));
    await userEvent.setup({ delay: null }).click(await screen.findByTestId('datalake-research-run-btn-config-1'));

    expect(startResearchRunMutate).toHaveBeenCalledWith('config-1');
  });

  // The draft lives in the panel's own state, so anything that unmounts the panel takes with it
  // work the curator never got the chance to save.
  it('keeps an unsaved configuration draft while the curator visits another tab', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-research'));
    await user.click(await screen.findByTestId('datalake-research-new-btn'));
    await typeIn(user, screen.getByTestId('datalake-research-name-input'), 'Weekly sweep');

    await user.click(screen.getByTestId('datalake-settings-tab-settings'));
    await user.click(screen.getByTestId('datalake-settings-tab-research'));

    expect(screen.getByTestId('datalake-research-form')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-research-name-input')).toHaveValue('Weekly sweep');
  });

  // The quieter half of the same bug: the panel reports its dirty state, so an unmount reported
  // clean and the close confirm stopped firing at the moment there was most to lose.
  it('still warns on close when an unsaved draft was left behind on another tab', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={onClose} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-research'));
    await user.click(await screen.findByTestId('datalake-research-new-btn'));
    await typeIn(user, screen.getByTestId('datalake-research-name-input'), 'Weekly sweep');
    await user.click(screen.getByTestId('datalake-settings-tab-settings'));

    await user.click(screen.getByTestId('datalake-settings-close-btn'));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-discard-confirm')).toBeInTheDocument();
  });

  // The flip side of keeping the panel alive: a draft that outlived its own lake would be offered
  // for saving against the next one. Same seed-once-per-lake rule the settings form already holds.
  it('does not carry a draft over to a different lake', async () => {
    const user = userEvent.setup({ delay: null });
    const { rerender } = render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-research'));
    await user.click(await screen.findByTestId('datalake-research-new-btn'));
    await typeIn(user, screen.getByTestId('datalake-research-name-input'), 'Weekly sweep');

    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-res-3' }} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-settings-tab-research'));
    expect(screen.queryByTestId('datalake-research-form')).not.toBeInTheDocument();
  });
});

describe('DataLakeSettingsModal - Test this lake', () => {
  it('hides the action for a reader (canManage: false)', () => {
    const readerLake = { ...openLake, id: 'lake-11', canManage: false };
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.queryByTestId(`datalake-settings-test-btn-${readerLake.id}`)).not.toBeInTheDocument();
  });

  it('opens the scope dialog pre-selecting the lake under test, and starts a scoped chat on confirm', async () => {
    startChatWithLakesMock.mockResolvedValue({ id: 'session-1' });
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={onClose} />
      </Wrapper>
    );

    await user.click(screen.getByTestId(`datalake-settings-test-btn-${openLake.id}`));
    expect(screen.getByTestId('test-lake-scope-dialog')).toBeInTheDocument();
    // openLake.id === 'lake-2', so its checkbox starts checked; the other lake does not.
    expect(screen.getByTestId('test-lake-scope-checkbox-lake-2').querySelector('input')).toBeChecked();
    expect(screen.getByTestId('test-lake-scope-checkbox-lake-1').querySelector('input')).not.toBeChecked();

    await user.click(screen.getByTestId('test-lake-scope-checkbox-lake-1').querySelector('input')!);
    await user.click(screen.getByTestId('test-lake-scope-confirm-btn'));

    // Tags come back in the fetched-lakes list order, not selection order. The fixture tags are
    // deliberately unequal to the lake ids and carry the `datalake:` prefix, so this discriminates
    // both an id-for-tag mixup and a dropped prefix. The exact-object match also pins that the
    // lake-under-test's own `groundingMode` rides along, not some other value.
    expect(startChatWithLakesMock).toHaveBeenCalledWith({
      retrievalTags: ['datalake:test-lake', 'datalake:open-lake'],
      preauthorizedLakeIds: [],
      groundingMode: 'retrieve',
    });
    // The scope dialog is a separate flow from the settings form - confirming it must not also
    // close the settings modal out from under the caller.
    expect(onClose).not.toHaveBeenCalled();
  });

  it('surfaces a toast and keeps the dialog open when the session create fails', async () => {
    startChatWithLakesMock.mockRejectedValue(new Error('boom'));
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId(`datalake-settings-test-btn-${openLake.id}`));
    await user.click(screen.getByTestId('test-lake-scope-confirm-btn'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not start a test chat for this lake'));
    expect(screen.getByTestId('test-lake-scope-dialog')).toBeInTheDocument();
  });

  it("surfaces the route's own refusal rather than the generic fallback", async () => {
    // An axios rejection, not a plain Error: the route's reason lives on response.data.error, and
    // axios's `message` is only "Request failed with status code N" - a plain-Error mock cannot
    // tell a working extraction from a broken one.
    startChatWithLakesMock.mockRejectedValue({
      message: 'Request failed with status code 403',
      response: { data: { error: 'You do not manage data lake lake-1' } },
    });
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={openLake} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId(`datalake-settings-test-btn-${openLake.id}`));
    await user.click(screen.getByTestId('test-lake-scope-confirm-btn'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You do not manage data lake lake-1'));
  });
});

describe('DataLakeSettingsModal - lake memory toggle', () => {
  beforeEach(() => {
    updateMutate.mockReset();
    lakeMemoryPlatformEnabled.mockReset();
    lakeMemoryPlatformEnabled.mockReturnValue(true);
  });

  it('renders for an editor, seeded from the lake, and does not render for a non-editor', () => {
    const readerLake = { ...openLake, id: 'lake-mem-1', canManage: false };
    const { rerender } = render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-mem-2', lakeMemoryEnabled: true }} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.getByTestId('datalake-memory-toggle')).toBeChecked();

    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.queryByTestId('datalake-memory-toggle')).not.toBeInTheDocument();
  });

  it('sends the toggled value only when the editor changes it', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-mem-3' }} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-memory-toggle'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ lakeMemoryEnabled: true });
  });

  it('never sends lakeMemoryEnabled when the editor leaves it unchanged', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-mem-4' }} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('lakeMemoryEnabled');
  });

  it('explains the platform kill-switch when it is off, without hiding the toggle', () => {
    lakeMemoryPlatformEnabled.mockReturnValue(false);
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-mem-5', lakeMemoryEnabled: true }} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-memory-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-memory-toggle-help')).toHaveTextContent(/disabled platform-wide/i);
  });
});

describe('DataLakeSettingsModal - reader-prompt toggle (injectPromptForReaders)', () => {
  beforeEach(() => {
    updateMutate.mockReset();
  });

  it('renders for a manager and does not render for a non-manager', () => {
    const readerLake = { ...openLake, id: 'lake-reader-1', canManage: false };
    const { rerender } = render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-reader-2' }} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.getByTestId('datalake-reader-prompt-toggle')).toBeInTheDocument();

    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={readerLake} onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.queryByTestId('datalake-reader-prompt-toggle')).not.toBeInTheDocument();
  });

  it('sends injectPromptForReaders: true only when the editor toggles it and saves', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-reader-3' }} onClose={vi.fn()} />
      </Wrapper>
    );

    await user.click(screen.getByTestId('datalake-reader-prompt-toggle'));
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ injectPromptForReaders: true });
  });

  it('never sends injectPromptForReaders when the editor leaves it unchanged', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-reader-4' }} onClose={vi.fn()} />
      </Wrapper>
    );

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('injectPromptForReaders');
  });

  it('warns the toggle has no effect when the lake has no access tag or entitlement', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...openLake, id: 'lake-reader-5' }} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-reader-prompt-toggle-help')).toHaveTextContent(/has no effect/i);
  });

  it('describes what the toggle does once the lake has an access tag', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...gatedLake, id: 'lake-reader-6' }} onClose={vi.fn()} />
      </Wrapper>
    );

    expect(screen.getByTestId('datalake-reader-prompt-toggle-help')).not.toHaveTextContent(/has no effect/i);
  });
});

describe('DataLakeSettingsModal - closing with unsaved edits', () => {
  const manageableLake = { ...openLake, id: 'lake-close-1' };

  beforeEach(() => {
    useDataLakeResearchConfigsMock.mockReturnValue({ data: [], isLoading: false, isForbidden: false, error: null });
    useDataLakeResearchRunsMock.mockReturnValue({ data: [], isLoading: false, isForbidden: false, error: null });
  });

  const renderModal = (onClose = vi.fn()) => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={onClose} />
      </Wrapper>
    );
    return onClose;
  };

  it('closes straight away on Escape when nothing was edited', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = renderModal();

    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('datalake-discard-confirm')).not.toBeInTheDocument();
  });

  it('asks before Escape discards an edit, and keeps the edit when the user backs out', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = renderModal();

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.keyboard('{Escape}');

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-discard-confirm')).toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-discard-keep-btn'));

    await waitFor(() => expect(screen.queryByTestId('datalake-discard-confirm')).not.toBeInTheDocument());
    expect(within(screen.getByTestId('datalake-settings-name')).getByRole('textbox')).toHaveValue('Open Lake renamed');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes once the user confirms the discard', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = renderModal();

    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-close-btn'));
    await user.click(screen.getByTestId('datalake-discard-confirm-btn'));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('treats an edit that is typed back to the original as clean', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = renderModal();

    await user.type(screen.getByTestId('datalake-settings-name'), 'x');
    await user.type(screen.getByTestId('datalake-settings-name'), '{Backspace}');
    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not count a background refetch of the lake as an unsaved edit', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    const { rerender } = render(
      <Wrapper>
        <DataLakeSettingsModal lake={manageableLake} onClose={onClose} />
      </Wrapper>
    );
    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={{ ...manageableLake, name: 'Renamed elsewhere' }} onClose={onClose} />
      </Wrapper>
    );

    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lets Escape close an open listbox without closing the dialog', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = renderModal();

    await user.click(screen.getByTestId('datalake-grounding-mode-button'));
    expect(screen.getByTestId('datalake-grounding-mode-button')).toHaveAttribute('aria-expanded', 'true');

    await user.keyboard('{Escape}');

    expect(screen.getByTestId('datalake-grounding-mode-button')).toHaveAttribute('aria-expanded', 'false');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-settings-modal')).toBeInTheDocument();
  });

  it('offers a close button on a tab without Save/Cancel', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = renderModal();

    await user.click(screen.getByTestId('datalake-settings-tab-research'));
    expect(screen.queryByTestId('datalake-settings-save-btn')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-settings-close-btn'));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks before discarding an unsaved research configuration', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = renderModal();

    await user.click(screen.getByTestId('datalake-settings-tab-research'));
    await user.click(screen.getByTestId('datalake-research-new-btn'));
    await typeIn(user, screen.getByTestId('datalake-research-name-input'), 'Weekly sweep');
    await user.click(screen.getByTestId('datalake-settings-close-btn'));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-discard-confirm')).toBeInTheDocument();
  });
});

describe('DataLakeSettingsModal - dialog width', () => {
  const renderLake = (lake: typeof openLake) =>
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={lake} onClose={vi.fn()} />
      </Wrapper>
    );
  const maxWidthOf = () => window.getComputedStyle(screen.getByTestId('datalake-settings-modal')).maxWidth;

  it('stays at 28rem when no tabs are shown', () => {
    const lake = { ...openLake, id: 'lake-width-1', canManage: false, embeddingSpendMicroUsd: undefined };
    renderLake(lake);
    expect(screen.queryByTestId('datalake-settings-tab-settings')).not.toBeInTheDocument();
    expect(maxWidthOf()).toBe('28rem');
  });

  it('is 44rem when tabs are shown, and stays 44rem on another tab', async () => {
    const user = userEvent.setup({ delay: null });
    const lake = { ...openLake, id: 'lake-width-2', embeddingSpendMicroUsd: 0 };
    renderLake(lake);
    expect(maxWidthOf()).toBe('44rem');
    await user.click(screen.getByTestId('datalake-settings-tab-spend'));
    expect(maxWidthOf()).toBe('44rem');
  });
});

describe('DataLakeSettingsModal - owner-only sharing changes', () => {
  const curator = { ...openLake, id: 'lake-own-1', isOwn: false };
  const curatorTagged = { ...curator, requiredUserTag: 'Opti' };
  const curatorOrg = { ...curatorTagged, organizationId: 'org-1' };
  const msg = 'datalake-settings-gate-owner-only';
  const renderLake = (lake: typeof curator) =>
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={lake} onClose={vi.fn()} />
      </Wrapper>
    );

  beforeEach(() => {
    updateMutate.mockReset();
  });

  it('lets an owner add a tag to a private org-less lake', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake({ ...curator, isOwn: true });
    await typeIn(user, screen.getByTestId('datalake-settings-usertag'), 'Opti');
    expect(screen.queryByTestId(msg)).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeEnabled();
  });

  it('blocks a curator adding a tag to a private org-less lake', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake(curator);
    await typeIn(user, screen.getByTestId('datalake-settings-usertag'), 'Opti');
    expect(screen.getByTestId(msg)).toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeDisabled();
  });

  it('allows a curator clearing a tag on a private org-less lake (narrowing)', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake(curatorTagged);
    await user.clear(within(screen.getByTestId('datalake-settings-usertag')).getByRole('textbox'));
    expect(screen.queryByTestId(msg)).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeEnabled();
  });

  it('blocks a curator clearing a tag on an org lake (widening)', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake(curatorOrg);
    await user.clear(within(screen.getByTestId('datalake-settings-usertag')).getByRole('textbox'));
    expect(screen.getByTestId(msg)).toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeDisabled();
  });

  it('disables the exposing radios for a curator and explains why', () => {
    renderLake(curator);
    expect(within(screen.getByTestId('datalake-settings-visibility-org')).getByRole('radio')).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Public' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Private' })).toBeEnabled();
    expect(screen.getByTestId('datalake-settings-visibility-owner-only')).toBeInTheDocument();
  });

  it('keeps Private open on an ungated org lake but closes it on a gated one', () => {
    const { unmount } = renderLake({ ...curator, organizationId: 'org-1' });
    expect(screen.getByRole('radio', { name: 'Private' })).toBeEnabled();
    unmount();
    renderLake(curatorOrg);
    expect(screen.getByRole('radio', { name: 'Private' })).toBeDisabled();
  });

  it('keeps Private and Public enabled for a curator on a public lake', () => {
    renderLake({ ...curator, isPublic: true });
    expect(screen.getByRole('radio', { name: 'Private' })).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'Public' })).toBeEnabled();
  });

  it('keeps Organization enabled for a curator on an org lake', () => {
    renderLake(curatorOrg);
    expect(within(screen.getByTestId('datalake-settings-visibility-org')).getByRole('radio')).toBeEnabled();
  });

  it('keeps Private enabled for an owner on a gated org lake', () => {
    renderLake({ ...curatorOrg, isOwn: true });
    expect(screen.getByRole('radio', { name: 'Private' })).toBeEnabled();
  });

  describe('with a team account selected', () => {
    beforeEach(() => {
      const team = { id: 'org-1', name: 'Team', personal: false };
      accountsState.value = { accounts: [team], selectedAccount: team };
    });

    it('disables Organization for a curator on a private ungated lake', () => {
      renderLake(curator);
      expect(within(screen.getByTestId('datalake-settings-visibility-org')).getByRole('radio')).toBeDisabled();
    });

    it('enables Organization for an owner on a private ungated lake', () => {
      renderLake({ ...curator, isOwn: true });
      expect(within(screen.getByTestId('datalake-settings-visibility-org')).getByRole('radio')).toBeEnabled();
    });
  });

  it('lets an owner clear a tag on a gated org lake', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake({ ...curatorOrg, isOwn: true });
    await user.clear(within(screen.getByTestId('datalake-settings-usertag')).getByRole('textbox'));
    expect(screen.queryByTestId(msg)).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeEnabled();
  });

  it('blocks a curator adding an entitlement to a private org-less lake', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake(curator);
    await typeIn(user, within(screen.getByTestId('datalake-settings-entitlement')).getByRole('textbox'), 'product:pro');
    expect(screen.getByTestId(msg)).toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeDisabled();
  });

  it('blocks a curator changing a tag on a private org-less lake', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake({ ...curator, requiredUserTag: 'a' });
    const input = within(screen.getByTestId('datalake-settings-usertag')).getByRole('textbox');
    await user.clear(input);
    await user.type(input, 'b');
    expect(screen.getByTestId(msg)).toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeDisabled();
  });

  it('lets a curator save a description edit on a gated lake', async () => {
    const user = userEvent.setup({ delay: null });
    renderLake(curatorOrg);
    await typeIn(user, screen.getByLabelText('Description'), ' more');
    expect(screen.getByTestId('datalake-settings-save-btn')).toBeEnabled();
    await user.click(screen.getByTestId('datalake-settings-save-btn'));
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });
});

describe('DataLakeSettingsModal - initialTab', () => {
  const lake = { ...openLake, id: 'lake-init-1', canManage: true };
  const reader = { ...openLake, id: 'lake-init-2', canManage: false, embeddingSpendMicroUsd: 0 };
  const selected = (tab: string) =>
    expect(screen.getByTestId(`datalake-settings-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');

  it('opens on the requested tab', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={lake} initialTab="proposals" onClose={vi.fn()} />
      </Wrapper>
    );
    selected('proposals');
  });

  it('shows the research panel when opened on Research', async () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={lake} initialTab="research" onClose={vi.fn()} />
      </Wrapper>
    );
    selected('research');
    expect(await screen.findByTestId('datalake-research-panel')).toBeVisible();
  });

  it('opens on Settings when no tab is requested', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={lake} onClose={vi.fn()} />
      </Wrapper>
    );
    selected('settings');
  });

  it('falls back to Settings when the requested tab is not visible to the user', () => {
    render(
      <Wrapper>
        <DataLakeSettingsModal lake={reader} initialTab="research" onClose={vi.fn()} />
      </Wrapper>
    );
    expect(screen.queryByTestId('datalake-settings-tab-research')).toBeNull();
    selected('settings');
  });

  it('applies the requested tab on each open, not just the first', () => {
    const { rerender } = render(
      <Wrapper>
        <DataLakeSettingsModal lake={lake} initialTab="research" onClose={vi.fn()} />
      </Wrapper>
    );
    selected('research');

    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={null} onClose={vi.fn()} />
      </Wrapper>
    );
    rerender(
      <Wrapper>
        <DataLakeSettingsModal lake={lake} initialTab="proposals" onClose={vi.fn()} />
      </Wrapper>
    );
    selected('proposals');
  });
});
