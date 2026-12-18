import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import SelectedLakeHeader from './SelectedLakeHeader';
import { DATA_LAKES, type ManageableDataLakeConfig } from '@bike4mind/common';

// The strip's two buttons are its whole reason to exist, and both are store writers - so the
// store is a real spy pair rather than a partial stub. A stub missing one of these makes the
// corresponding click throw "is not a function", which a presence-only assertion cannot see.
const { openWizardForLake, openManager, closeManager, navigate } = vi.hoisted(() => ({
  openWizardForLake: vi.fn(),
  openManager: vi.fn(),
  closeManager: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('@client/app/stores/useDataLakeWizardStore', async importOriginal => ({
  // Keep the real toWizardTargetLake: it is a pure projection, and stubbing it would hide a
  // drifted field from every caller this suite covers.
  ...(await importOriginal<typeof import('@client/app/stores/useDataLakeWizardStore')>()),
  useDataLakeWizardStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ openWizardForLake, openManager, closeManager }),
}));

// LakeSourceConnectActions itself stays real: it gates GitHub on the lake's scope and creator, so a
// header that forwards a trimmed lake silently drops the GitHub control. Only its data and leaves are stubbed.
const h = vi.hoisted(() => ({ gitHubFlag: { current: true } }));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({
    isAdminFeatureEnabled: (key: string) => key === 'EnableDataLakeGitHub' && h.gitHubFlag.current,
    isFeatureEnabled: vi.fn(),
    isLoading: false,
  }),
}));
vi.mock('@client/app/hooks/data/googleDrive', () => ({ useLakeDriveConnection: () => ({ data: null }) }));
vi.mock('@client/app/hooks/data/githubLake', () => ({ useLakeGitHubConnection: () => ({ data: null }) }));
vi.mock('@client/app/components/DataLakeWizard/steps/DriveConnectAction', () => ({
  default: () => <div data-testid="drive-connect-action" />,
}));
vi.mock('@client/app/components/DataLakeWizard/steps/GitHubConnectAction', () => ({
  default: () => <div data-testid="github-connect-action" />,
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const lake = (over: Partial<ManageableDataLakeConfig> = {}): ManageableDataLakeConfig =>
  ({
    id: 'lake-1',
    slug: 'ops',
    name: 'Ops Lake',
    fileTagPrefix: 'ops:',
    datalakeTag: 'datalake:ops',
    requiredUserTag: undefined,
    requiredEntitlement: undefined,
    organizationId: 'org-1',
    isOwn: true,
    isCreator: true,
    canRebuild: false,
    canManage: true,
    ...over,
  }) as ManageableDataLakeConfig;

const renderHeader = (
  over: Partial<ManageableDataLakeConfig> = {},
  onConfigureLake?: (l: ManageableDataLakeConfig) => void
) =>
  render(
    <Wrapper>
      <SelectedLakeHeader lake={lake(over)} onConfigureLake={onConfigureLake} />
    </Wrapper>
  );

beforeEach(() => {
  openWizardForLake.mockClear();
  openManager.mockClear();
  closeManager.mockClear();
  navigate.mockClear();
  h.gitHubFlag.current = true;
});

describe('SelectedLakeHeader', () => {
  it("shows a typed prefix but hides a GitHub connector lake's generated one", () => {
    const { unmount } = renderHeader();
    expect(screen.getByTestId('datalake-selected-lake-prefix')).toHaveTextContent('ops:');
    unmount();
    renderHeader({ origin: 'connector-fed', fileTagPrefix: 'gh-1a2b3c4d:' });
    expect(screen.queryByTestId('datalake-selected-lake-prefix')).not.toBeInTheDocument();
  });

  it('opens the append wizard targeting the scoped lake', () => {
    renderHeader();

    fireEvent.click(screen.getByTestId('datalake-selected-lake-addfiles-btn'));

    expect(openWizardForLake).toHaveBeenCalledTimes(1);
    // The wizard needs the lake's identity AND its tagging rules, or the append lands untagged.
    expect(openWizardForLake).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'lake-1', slug: 'ops', name: 'Ops Lake', fileTagPrefix: 'ops:' })
    );
  });

  it('opens the lake page on the settings sheet for a lake the caller manages', () => {
    renderHeader();

    fireEvent.click(screen.getByTestId('datalake-selected-lake-manage-btn'));

    expect(navigate).toHaveBeenCalledWith({
      to: '/lakes/$lakeId',
      params: { lakeId: 'lake-1' },
      search: { settings: 'settings' },
    });
    expect(closeManager).toHaveBeenCalled();
    expect(openManager).not.toHaveBeenCalled();
  });

  it('opens the lake page alone for a reader', () => {
    renderHeader({ canManage: false });

    fireEvent.click(screen.getByTestId('datalake-selected-lake-manage-btn'));

    expect(navigate).toHaveBeenCalledWith({ to: '/lakes/$lakeId', params: { lakeId: 'lake-1' }, search: undefined });
  });

  it('calls onConfigureLake instead of navigating when the host passes it', () => {
    const onConfigureLake = vi.fn();
    renderHeader({}, onConfigureLake);

    fireEvent.click(screen.getByTestId('datalake-selected-lake-manage-btn'));

    expect(onConfigureLake).toHaveBeenCalledWith(expect.objectContaining({ id: 'lake-1' }));
    expect(navigate).not.toHaveBeenCalled();
    expect(openManager).not.toHaveBeenCalled();
  });

  it('keeps a built-in lake on the manager', () => {
    renderHeader({ id: DATA_LAKES[0].id });

    fireEvent.click(screen.getByTestId('datalake-selected-lake-manage-btn'));

    expect(openManager).toHaveBeenCalledWith('mine', DATA_LAKES[0].id);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('withholds Add files on a lake the caller cannot manage, keeping Configure', () => {
    renderHeader({ canManage: false });

    expect(screen.queryByTestId('datalake-selected-lake-addfiles-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-selected-lake-manage-btn')).toBeInTheDocument();
  });

  it('offers the Drive control only on an org lake the caller manages', () => {
    renderHeader();
    expect(screen.getByTestId('datalake-selected-lake-source')).toBeInTheDocument();
  });

  it('offers both Drive and GitHub on an org lake with GitHub enabled', () => {
    renderHeader();
    expect(screen.getByTestId('drive-connect-action')).toBeInTheDocument();
    expect(screen.getByTestId('github-connect-action')).toBeInTheDocument();
  });

  it('offers the Drive control on a personal lake the caller created', () => {
    // A personal lake's connection syncs on its creator's own Google grant (authorizeLakeConnectorAccess),
    // so creation - not org management, and not effective ownership - is the gate here. GitHub uses
    // the same gate.
    renderHeader({ organizationId: undefined, isCreator: true });
    expect(screen.getByTestId('datalake-selected-lake-source')).toBeInTheDocument();
    expect(screen.getByTestId('drive-connect-action')).toBeInTheDocument();
    expect(screen.getByTestId('github-connect-action')).toBeInTheDocument();
  });

  it('withholds the Drive control on a personal lake the caller owns but did not create', () => {
    // After an ownership transfer, isOwn is true but isCreator is false - membership and the
    // ingest's admin-actor writes are anchored to createdByUserId, so the control must follow
    // isCreator, not isOwn.
    renderHeader({ organizationId: undefined, isOwn: true, isCreator: false });
    expect(screen.queryByTestId('datalake-selected-lake-source')).not.toBeInTheDocument();
  });

  it('offers the Drive control on a personal lake the caller created but no longer owns', () => {
    renderHeader({ organizationId: undefined, isOwn: false, isCreator: true });
    expect(screen.getByTestId('datalake-selected-lake-source')).toBeInTheDocument();
  });

  it.each([
    ['a personal lake the caller did not create', { organizationId: undefined, isCreator: false }],
    ['an org lake the caller cannot manage', { canManage: false }],
  ])('withholds the Drive control on %s', (_label, over) => {
    // Server-side the status route 404s for anyone but an org lake's owner/manager or a personal
    // lake's own creator, so a control here could only ever fail.
    renderHeader(over as Partial<ManageableDataLakeConfig>);
    expect(screen.queryByTestId('datalake-selected-lake-source')).not.toBeInTheDocument();
  });

  it('shows the visibility and prefix the strip lacks, leaving draft and not-searched state to it', () => {
    renderHeader({
      status: 'draft',
      retrievable: false,
      fileTagPrefix: 'acme:',
      isPublic: false,
      organizationId: 'org-1',
    });
    expect(screen.getByTestId('datalake-selected-lake-visibility')).toHaveTextContent('Organization');
    expect(screen.getByTestId('datalake-selected-lake-prefix')).toHaveTextContent('acme:');
    expect(screen.queryByTestId('datalake-selected-draft-chip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-selected-lake-unsearchable')).not.toBeInTheDocument();
  });
});
