import type { ReactNode } from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { useUser } from '@client/app/contexts/UserContext';
import ConfigStep from './ConfigStep';

// Stub only the hooks; the pure slug helpers live in the unmocked dataLakeSlug
// module so this test exercises the real slugify logic.
vi.mock('@client/app/hooks/data/dataLakeWizard', () => ({
  useComputeHashes: () => ({ mutate: vi.fn(), isPending: false }),
  useCheckDuplicates: () => ({ mutate: vi.fn(), isPending: false }),
}));
// ConfigStep reads the collision hook; the name/duplicate-name hint moved to the source step,
// so this is the only lake-hook it still needs.
const prefixClash = vi.hoisted(() => ({ current: undefined as { name: string; fileTagPrefix: string } | undefined }));

const slugPreview = vi.hoisted(() => ({ current: undefined as string | undefined }));
// The server's free-prefix answer. undefined echoes the sent prefix (free); null is "no answer".
const prefixPreview = vi.hoisted(() => ({
  current: undefined as string | null | undefined,
  calls: [] as { tagPrefix: string | undefined; enabled: boolean }[],
}));
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useDuplicatePrefixLake: () => prefixClash.current,
  activeOrgId: () => undefined,
  useDataLakeSlugPreview: (_name: string, tagPrefix: string | undefined, enabled: boolean) => {
    prefixPreview.calls.push({ tagPrefix, enabled });
    return {
      data: {
        slug: slugPreview.current,
        tagPrefix: prefixPreview.current === undefined ? (tagPrefix ?? null) : prefixPreview.current,
      },
    };
  },
}));

// The embedding-cost estimate reads admin settings via react-query; stub the values instead of
// standing up a QueryClientProvider. Steady state: spend governance on with a real budget and a
// priced model, so the estimate/budget suite below controls exactly the values that matter.
const settingsValues = vi.hoisted(() => ({
  current: {
    dataLakeEmbeddingSpendEnabled: 'true' as string | boolean | undefined,
    dataLakeEmbeddingBudgetPerRunUsd: '5' as string | number | undefined,
    defaultEmbeddingModel: 'text-embedding-3-small' as string | undefined,
  },
  // Server-resolved, so it is NOT a settings key - undefined is the steady state (unknown, or a
  // deployment that holds the advertised model's credential and substitutes nothing).
  effectiveModel: undefined as string | undefined,
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: keyof typeof settingsValues.current) => settingsValues.current[key],
  useEffectiveEmbeddingModel: () => settingsValues.effectiveModel,
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const seedConfig = (over: {
  tagPrefix?: string;
  name?: string;
  targetLake?: unknown;
  allFiles?: unknown[];
  conflictResolution?: 'skip' | 'update' | 'duplicate';
}) =>
  useDataLakeWizardStore.setState({
    step: 'config',
    targetLake: (over.targetLake ?? null) as never,
    allFiles: (over.allFiles ?? []) as never,
    optionalSteps: { preview: false, taxonomy: false },
    config: {
      name: over.name ?? 'My Lake',
      description: '',
      tagPrefix: over.tagPrefix ?? 'test:',
      requiredUserTag: '',
      requiredEntitlement: '',
      conflictResolution: over.conflictResolution ?? 'skip',
    },
  });

const mockWizardFile = (name: string, size: number, overrides: Record<string, unknown> = {}) => ({
  file: { name } as File,
  relativePath: name,
  size,
  type: 'text/plain',
  excluded: false,
  isDuplicate: false,
  ...overrides,
});

const renderStep = () =>
  render(
    <TestWrapper>
      <ConfigStep />
    </TestWrapper>
  );

afterEach(() => {
  useDataLakeWizardStore.getState().resetWizard();
  slugPreview.current = undefined;
  prefixPreview.current = undefined;
  settingsValues.current = {
    dataLakeEmbeddingSpendEnabled: 'true',
    dataLakeEmbeddingBudgetPerRunUsd: '5',
    defaultEmbeddingModel: 'text-embedding-3-small',
  };
  settingsValues.effectiveModel = undefined;
});

/**
 * The Tag Prefix's only editable home is here (the taxonomy step, its former competing
 * owner, was removed - AI tag suggestion now runs post-upload and never touches the prefix).
 * Append mode is the only case that still locks it, to the target lake's own prefix.
 */
describe('ConfigStep - Tag Prefix single editable home', () => {
  const prefixInput = () => screen.getByTestId('config-tag-prefix-input').querySelector('input') as HTMLInputElement;

  beforeEach(() => {
    prefixClash.current = undefined;
  });

  it('explains an overlapping prefix, which the server refuses at create', () => {
    // Two lakes sharing a prefix share their prefix-tagged files, so permanently deleting either
    // takes the other's. Start Upload is gated on this, so the field has to say why.
    prefixClash.current = { name: 'Acme Archive', fileTagPrefix: 'acme:' };
    seedConfig({ tagPrefix: 'acme:' });

    render(
      <TestWrapper>
        <ConfigStep />
      </TestWrapper>
    );

    const help = screen.getByTestId('datalake-config-tagprefix-help').textContent ?? '';
    expect(help).toMatch(/overlaps/i);
    expect(help).toContain('Acme Archive');
  });

  it('says nothing about overlap when the prefix is free', () => {
    seedConfig({ tagPrefix: 'acme:' });

    render(
      <TestWrapper>
        <ConfigStep />
      </TestWrapper>
    );

    expect(screen.getByTestId('datalake-config-tagprefix-help').textContent).not.toMatch(/overlaps/i);
  });

  it('is editable in create mode', () => {
    // Without this the user meets Start Upload's tagPrefix>=2 gate with no field to fix it.
    seedConfig({ tagPrefix: 'my-lake:' });

    renderStep();

    expect(prefixInput().disabled).toBe(false);
    expect(screen.getByText(/Derived from the name/i)).toBeInTheDocument();
  });

  it('flags a reserved prefix, where the derive could produce one', () => {
    // A lake named "Datalake" derives exactly this prefix, so the editable path needs the
    // same message - see the guard in deriveTagPrefixFromName.
    seedConfig({ tagPrefix: 'datalake:' });

    renderStep();

    expect(screen.getByTestId('datalake-config-tagprefix-help').textContent).toMatch(/reserved/i);
    expect(prefixInput().disabled).toBe(false);
  });

  // #1817: this is the message that was missing entirely - the create just 422'd with the
  // form showing nothing, so the limit has to be named here, next to the field.
  it('names the 30-character limit, and the actual length, for an over-long prefix', () => {
    seedConfig({ tagPrefix: 'triage-router-dry-run-test-ken-delete-after:' });

    renderStep();

    const help = screen.getByTestId('datalake-config-tagprefix-help').textContent ?? '';
    expect(help).toContain('30 characters or fewer');
    expect(help).toContain('44');
    expect(prefixInput().disabled).toBe(false);
  });

  it('flags a prefix that only busts the limit once its trailing ":" is added', () => {
    seedConfig({ tagPrefix: 'a'.repeat(30) });

    renderStep();

    expect(screen.getByTestId('datalake-config-tagprefix-help').textContent).toMatch(/30 characters or fewer/);
  });

  it('locks the prefix to the target lake in append mode (taxonomy is never offered there)', () => {
    seedConfig({
      tagPrefix: 'niche:',
      targetLake: { id: 'l1', name: 'Niche', slug: 'niche', fileTagPrefix: 'niche:' },
    });

    renderStep();

    expect(prefixInput().disabled).toBe(true);
    expect(prefixInput().value).toBe('niche:');
    expect(screen.getByText(/Inherited from the existing data lake/i)).toBeInTheDocument();
    expect(screen.getByTestId('config-append-alert')).toHaveTextContent('niche:');
  });

  it('hides the generated gh- prefix of a GitHub connector lake in append mode', () => {
    seedConfig({
      tagPrefix: 'gh-abc123:',
      targetLake: {
        id: 'l1',
        name: 'acme/docs',
        slug: 'acme-docs',
        fileTagPrefix: 'gh-abc123:',
        origin: 'connector-fed',
      },
    });

    renderStep();

    expect(screen.queryByTestId('config-tag-prefix-input')).toBeNull();
    expect(screen.getByTestId('config-append-alert')).not.toHaveTextContent('gh-abc123');
    expect(screen.getByTestId('config-append-alert')).not.toHaveTextContent(/prefix/i);
  });
});

/**
 * The name is set on the source step now, so Config echoes it read-only: this is the last
 * screen before upload and must still say what is about to be created.
 */
describe('ConfigStep - identity summary', () => {
  it('echoes the name and its derived slug in create mode', () => {
    seedConfig({ name: 'Legal Contracts' });

    renderStep();

    expect(screen.getByTestId('config-summary-name')).toHaveTextContent('Legal Contracts');
    expect(screen.getByText('legal-contracts')).toBeInTheDocument();
  });

  it('shows the server slug preview in create mode, which wins over what the name slugifies to', () => {
    // A lake (possibly deleted) already holds "legal-contracts", so create would mint "-1".
    slugPreview.current = 'legal-contracts-1';
    seedConfig({ name: 'Legal Contracts' });

    renderStep();

    expect(screen.getByText('legal-contracts-1')).toBeInTheDocument();
  });

  it('keeps the slug of the lake a same-prefix retry will restore, not the preview that counts it as taken', () => {
    // A failed attempt archived "legal-contracts"; the server preview counts it and says "-1".
    slugPreview.current = 'legal-contracts-1';
    seedConfig({ name: 'Legal Contracts', tagPrefix: 'legal:' });
    useDataLakeWizardStore.setState({ recoverableLake: { id: 'lake1', tagPrefix: 'legal:', slug: 'legal-contracts' } });

    renderStep();

    expect(screen.getByText('legal-contracts')).toBeInTheDocument();
    expect(screen.queryByText('legal-contracts-1')).not.toBeInTheDocument();
  });

  it('shows the server preview once the prefix changes, since that retry creates a fresh lake', () => {
    slugPreview.current = 'legal-contracts-1';
    seedConfig({ name: 'Legal Contracts', tagPrefix: 'other:' });
    useDataLakeWizardStore.setState({ recoverableLake: { id: 'lake1', tagPrefix: 'legal:', slug: 'legal-contracts' } });

    renderStep();

    expect(screen.getByText('legal-contracts-1')).toBeInTheDocument();
  });

  it('shows the target lake real slug in append mode, not what the name slugifies to', () => {
    // The lake's stored slug can be disambiguated (e.g. "niche-2") and differ from
    // slugify(name); the summary must show the real appended slug.
    seedConfig({
      name: 'Niche',
      targetLake: { id: 'lake-1', name: 'Niche', slug: 'niche-2', fileTagPrefix: 'niche:' },
    });

    renderStep();

    expect(screen.getByText('niche-2')).toBeInTheDocument();
  });

  it('offers no editable name field - the source step is its single home', () => {
    seedConfig({ name: 'Legal Contracts' });

    renderStep();

    expect(screen.queryByTestId('config-name-input')).toBeNull();
  });
});

describe('ConfigStep - embedding cost estimate banner', () => {
  it('shows the estimate line for a plausible, in-budget upload', () => {
    seedConfig({ allFiles: [mockWizardFile('a.txt', 50_000)] });

    renderStep();

    expect(screen.getByTestId('datalake-estimate-line')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-estimate-over-budget-alert')).not.toBeInTheDocument();
  });

  it('shows the over-budget warning without disabling anything (advisory only)', () => {
    settingsValues.current.dataLakeEmbeddingBudgetPerRunUsd = '0.0000001';
    seedConfig({ allFiles: [mockWizardFile('big.txt', 5_000_000)] });

    renderStep();

    expect(screen.getByTestId('datalake-estimate-over-budget-alert')).toHaveTextContent(/approximate/i);
    expect(screen.getByTestId('datalake-estimate-over-budget-alert')).toHaveTextContent(/rounds up/i);
  });

  it('warns that indexing is paused (not silent) when spend governance is off', () => {
    settingsValues.current.dataLakeEmbeddingSpendEnabled = 'false';
    seedConfig({ allFiles: [mockWizardFile('a.txt', 50_000)] });

    renderStep();

    expect(screen.queryByTestId('datalake-estimate-line')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-estimate-over-budget-alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-estimate-spend-disabled-alert')).toHaveTextContent(/indexing is paused/i);
  });

  it('renders nothing for a self-host zero-price embedding model', () => {
    settingsValues.current.defaultEmbeddingModel = 'nomic-embed-text';
    seedConfig({ allFiles: [mockWizardFile('a.txt', 5_000_000)] });

    renderStep();

    expect(screen.queryByTestId('datalake-estimate-line')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-estimate-over-budget-alert')).not.toBeInTheDocument();
  });

  it('excludes a skipped duplicate from the estimate (it uploads nothing)', () => {
    settingsValues.current.dataLakeEmbeddingBudgetPerRunUsd = '0.0000001';
    seedConfig({
      allFiles: [mockWizardFile('dup.txt', 5_000_000, { isDuplicate: true })],
      conflictResolution: 'skip',
    });

    renderStep();

    // Nothing left to embed once the only file is a skipped duplicate - no estimate at all.
    expect(screen.queryByTestId('datalake-estimate-line')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-estimate-over-budget-alert')).not.toBeInTheDocument();
  });

  it('prices off the EFFECTIVE model, not the advertised one', () => {
    // On a stage that substitutes, the advertised model names a call that will never be made.
    // The two models here sit on opposite sides of the estimate's own silence rule - ada-002 is
    // priced, nomic-embed-text is zero-price - so the banner's ABSENCE is the assertion: pricing
    // off the advertised model would put a confident dollar figure on a run billing another rate.
    settingsValues.current.defaultEmbeddingModel = 'text-embedding-ada-002';
    settingsValues.effectiveModel = 'nomic-embed-text';
    seedConfig({ allFiles: [mockWizardFile('a.txt', 5_000_000)] });

    renderStep();

    expect(screen.queryByTestId('datalake-estimate-line')).not.toBeInTheDocument();
  });

  it('falls back to the advertised model while the effective one is unknown', () => {
    // undefined means "not resolved yet", not "no model" - the estimate is advisory, so the
    // advertised setting is the right stand-in here rather than going silent.
    settingsValues.effectiveModel = undefined;
    seedConfig({ allFiles: [mockWizardFile('a.txt', 50_000)] });

    renderStep();

    expect(screen.getByTestId('datalake-estimate-line')).toBeInTheDocument();
  });

  it('never touches the Start Upload button - advisory only', () => {
    settingsValues.current.dataLakeEmbeddingBudgetPerRunUsd = '0.0000001';
    seedConfig({ allFiles: [mockWizardFile('big.txt', 5_000_000)] });

    renderStep();

    expect(screen.getByTestId('datalake-estimate-over-budget-alert')).toBeInTheDocument();
    expect(screen.queryByTestId('wizard-start-upload-btn')).toBeNull();
  });
});

describe('ConfigStep - a prefix held by a lake the form cannot see', () => {
  // Reset before, not after: the afterEach resetWizard re-renders the still-mounted step.
  beforeEach(() => {
    prefixPreview.calls = [];
  });
  const help = () => screen.getByTestId('datalake-config-tagprefix-help');
  const seedAuto = (name: string) => {
    seedConfig({ name, tagPrefix: '' });
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();
  };

  it('swaps an auto-derived prefix for the free one and says why', () => {
    prefixPreview.current = 'acme-1:';
    seedAuto('Acme');

    renderStep();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('acme-1:');
    expect(help()).toHaveTextContent('"acme:" is held by another lake');
    expect(help()).toHaveTextContent('this one uses "acme-1:"');
    // The auto path never sends the prefix, so adopting the answer cannot re-key the query.
    expect(prefixPreview.calls.every(call => call.tagPrefix === undefined)).toBe(true);
  });

  it('flags a typed prefix that is held, naming a free one, and never rewrites it', () => {
    prefixPreview.current = 'legal-1:';
    seedConfig({ name: 'Acme', tagPrefix: 'legal:' });

    renderStep();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('legal:');
    expect(help()).toHaveTextContent('This prefix is held by another lake');
    expect(help()).toHaveTextContent('Try "legal-1:"');
  });

  it('drops the flag as soon as the typed prefix changes, before the debounced answer lands', () => {
    prefixPreview.current = 'legal-1:';
    seedConfig({ name: 'Acme', tagPrefix: 'legal:' });
    renderStep();
    expect(help()).toHaveTextContent('This prefix is held by another lake');

    // The mock still answers "legal-1:" for the stale `legal:` key; that answer is not about this value.
    act(() => useDataLakeWizardStore.getState().setTagPrefix('legal-new:'));

    expect(help()).not.toHaveTextContent('held by another lake');
  });

  it('flags nothing while the preview has no answer', () => {
    prefixPreview.current = null;
    seedConfig({ name: 'Acme', tagPrefix: 'legal:' });

    renderStep();

    expect(help()).not.toHaveTextContent('held by another lake');
  });

  it('shows no auto-pick note for a differing auto prefix the server never picked', () => {
    prefixPreview.current = null;
    seedAuto('Acme');
    useDataLakeWizardStore.setState(state => ({
      autoDerivedTagPrefix: 'acme-1:',
      config: { ...state.config, tagPrefix: 'acme-1:' },
    }));

    renderStep();

    expect(help()).not.toHaveTextContent('held by another lake');
  });

  it('neither queries nor adopts on a retry that will restore its own archived lake', () => {
    prefixPreview.current = 'acme-2:';
    seedAuto('Acme');
    useDataLakeWizardStore.setState(state => ({
      autoDerivedTagPrefix: 'acme-1:',
      config: { ...state.config, tagPrefix: 'acme-1:' },
      recoverableLake: { id: 'lake1', tagPrefix: 'acme-1:', slug: 'acme-1' },
    }));

    renderStep();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('acme-1:');
    expect(prefixPreview.calls.every(call => !call.enabled)).toBe(true);
    expect(help()).not.toHaveTextContent('held by another lake');
  });
});

describe('ConfigStep - platform lake option', () => {
  const checkbox = () => screen.queryByTestId('datalake-config-platform-checkbox');

  afterEach(() => {
    useUser.setState({ isAdmin: false });
  });

  it('is hidden from a non-admin', () => {
    useUser.setState({ isAdmin: false });
    seedConfig({});
    renderStep();
    expect(checkbox()).toBeNull();
  });

  it('is shown to an admin and writes platformLake to the wizard config', () => {
    useUser.setState({ isAdmin: true });
    seedConfig({});
    renderStep();
    const input = checkbox()!.querySelector('input') as HTMLInputElement;
    expect(input.checked).toBe(false);
    act(() => input.click());
    expect(useDataLakeWizardStore.getState().config.platformLake).toBe(true);
  });

  it('is hidden for an admin appending to an existing lake', () => {
    useUser.setState({ isAdmin: true });
    seedConfig({ targetLake: { id: 'l1', slug: 's', name: 'L', fileTagPrefix: 'p:' } });
    renderStep();
    expect(checkbox()).toBeNull();
  });
});
