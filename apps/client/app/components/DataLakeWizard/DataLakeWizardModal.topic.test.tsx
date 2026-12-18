import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import DataLakeWizardModal from './DataLakeWizardModal';

const { topicMutate, batchUploadMutate, prefixClash } = vi.hoisted(() => ({
  topicMutate: vi.fn(),
  batchUploadMutate: vi.fn(),
  prefixClash: { current: undefined as { name: string; fileTagPrefix: string } | undefined },
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock('@client/app/hooks/data/dataLakeWizard', () => ({
  useBatchUpload: () => ({ mutate: batchUploadMutate, isPending: false }),
  useCreateLakeFromDrive: () => ({ mutate: vi.fn(), isPending: false }),
  useComputeHashes: () => ({ mutate: vi.fn(), isPending: false }),
  useCheckDuplicates: () => ({ mutate: vi.fn(), isPending: false }),
  OFFLINE_MESSAGE: 'offline',
}));
vi.mock('@client/app/hooks/data/useCreateLakeFromTopic', () => ({
  useCreateLakeFromTopic: () => ({ mutate: topicMutate, isPending: false }),
}));
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useImproveResearchQuery: () => ({ mutate: vi.fn(), isPending: false }),
  useSuggestResearchSites: () => ({ mutate: vi.fn(), isPending: false }),
  researchAssistErrorText: () => 'error',
  useGetDataLakes: () => ({ data: [] }),
  useDuplicatePrefixLake: (_prefix: string, skip = false) => (skip ? undefined : prefixClash.current),
  activeOrgId: () => undefined,
  useDataLakeSlugPreview: () => ({ data: undefined }),
}));
vi.mock('@client/app/components/DataLakeWizard/steps/CreateSourceCards', () => ({
  default: () => <div data-testid="create-source-cards" />,
}));
vi.mock('@client/app/components/DataLakeWizard/steps/LakeSourceConnectActions', () => ({ default: () => null }));
vi.mock('@client/app/components/DataLakeWizard/steps/DrivePendingConnectAction', () => ({ default: () => null }));
vi.mock('@client/app/components/datalake/createLakeSources', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/components/datalake/createLakeSources')>()),
  useCreateLakeScope: () => ({ organizationId: undefined, isOrgOwnerOrManager: false }),
}));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isAdminFeatureEnabled: () => true }),
}));
vi.mock('@client/app/hooks/data/useDriveFolderEstimate', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/hooks/data/useDriveFolderEstimate')>()),
  useDriveFolderEstimate: () => ({ data: undefined, isLoading: false, isError: false }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const renderModal = () =>
  render(
    <TestWrapper>
      <DataLakeWizardModal />
    </TestWrapper>
  );

const nextBtn = () => screen.getByTestId('wizard-next-btn');

describe('DataLakeWizardModal - topic source', () => {
  beforeEach(() => {
    topicMutate.mockClear();
    batchUploadMutate.mockClear();
    prefixClash.current = undefined;
    const store = useDataLakeWizardStore.getState();
    store.openWizard();
    store.setCreateSource('topic');
  });

  afterEach(() => {
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('enables Next with no files once a template, a valid name and a query are set', () => {
    renderModal();
    expect(nextBtn()).toBeDisabled();

    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    expect(useDataLakeWizardStore.getState().allFiles).toHaveLength(0);
    expect(nextBtn()).not.toBeDisabled();

    fireEvent.change(screen.getByTestId('topic-query-input'), { target: { value: '  ' } });
    expect(nextBtn()).toBeDisabled();
  });

  it('holds Next for a feed topic until the address is an http(s) URL', () => {
    renderModal();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    act(() => useDataLakeWizardStore.getState().setTopic({ source: 'feed' }));
    expect(nextBtn()).toBeDisabled();

    fireEvent.change(screen.getByTestId('topic-feed-url-input'), { target: { value: 'ftp://example.com/feed' } });
    expect(nextBtn()).toBeDisabled();

    fireEvent.change(screen.getByTestId('topic-feed-url-input'), { target: { value: 'https://example.com/feed.xml' } });
    expect(nextBtn()).not.toBeDisabled();
  });

  it('holds Next on an unedited placeholder query', () => {
    renderModal();
    fireEvent.click(screen.getByTestId('topic-template-card-competitorNews'));
    expect(nextBtn()).toBeDisabled();
    fireEvent.change(screen.getByTestId('topic-query-input'), { target: { value: 'Launches from Example Corp' } });
    expect(nextBtn()).not.toBeDisabled();
  });

  it('needs only a name for Start empty', () => {
    renderModal();
    fireEvent.click(screen.getByTestId('topic-template-card-startEmpty'));
    expect(nextBtn()).toBeDisabled();
    fireEvent.change(screen.getByTestId('source-name-input').querySelector('input') as HTMLInputElement, {
      target: { value: 'Scratch lake' },
    });
    expect(nextBtn()).not.toBeDisabled();
  });

  it('goes source then configure, with a generated prefix, and Create lake starts the topic create', () => {
    renderModal();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    fireEvent.click(nextBtn());

    expect(useDataLakeWizardStore.getState().step).toBe('config');
    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('ai-lab-releases:');
    expect(screen.getByTestId('wizard-topic-config-step')).toBeInTheDocument();

    const create = screen.getByTestId('wizard-start-upload-btn');
    expect(create).toHaveTextContent('Create lake');
    fireEvent.click(create);
    expect(topicMutate).toHaveBeenCalledTimes(1);
    expect(batchUploadMutate).not.toHaveBeenCalled();
  });

  it('drops Back once the lake exists, so a retry cannot be pointed at a different lake', () => {
    renderModal();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    fireEvent.click(nextBtn());
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();

    act(() =>
      useDataLakeWizardStore
        .getState()
        .updateTopicProgress({ status: 'error', lakeId: 'lake-1', failedStep: 'config', errorMessage: 'x' })
    );
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  });

  it('lets Escape close the open Source select without closing the wizard or losing the query', () => {
    renderModal();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    fireEvent.change(screen.getByTestId('topic-query-input'), { target: { value: 'Edited query' } });
    const source = screen.getByTestId('topic-source-type-select');
    fireEvent.click(source);
    expect(source).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(source, { key: 'Escape' });

    expect(useDataLakeWizardStore.getState().isOpen).toBe(true);
    expect(screen.getByTestId('topic-query-input')).toHaveValue('Edited query');
  });

  describe('close, back and the create gate', () => {
    const toConfig = () => {
      renderModal();
      fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
      fireEvent.click(nextBtn());
    };
    const progress = (
      patch: Parameters<ReturnType<typeof useDataLakeWizardStore.getState>['updateTopicProgress']>[0]
    ) => act(() => useDataLakeWizardStore.getState().updateTopicProgress(patch));
    let confirmSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    });
    afterEach(() => confirmSpy.mockRestore());

    it('confirms before closing while the create is running, and stays open on cancel', () => {
      toConfig();
      progress({ status: 'running' });
      confirmSpy.mockReturnValue(false);
      fireEvent.click(screen.getByTestId('wizard-cancel-btn'));
      expect(confirmSpy).toHaveBeenCalledWith(
        'A lake is still being created. Close anyway? It will finish in the background.'
      );
      expect(useDataLakeWizardStore.getState().isOpen).toBe(true);

      confirmSpy.mockReturnValue(true);
      fireEvent.click(screen.getByTestId('wizard-cancel-btn'));
      expect(useDataLakeWizardStore.getState().isOpen).toBe(false);
    });

    it('confirms before closing after a partial failure', () => {
      toConfig();
      progress({ status: 'error', lakeId: 'lake-1', failedStep: 'config', errorMessage: 'x' });
      fireEvent.click(screen.getByTestId('wizard-cancel-btn'));
      expect(confirmSpy).toHaveBeenCalledWith('The lake was created as a draft and stays in your list. Close anyway?');
      expect(useDataLakeWizardStore.getState().isOpen).toBe(false);
    });

    it('closes without a prompt once the create is complete', () => {
      toConfig();
      progress({ status: 'complete', lakeId: 'lake-1' });
      fireEvent.keyDown(screen.getByTestId('data-lake-wizard-modal'), { key: 'Escape' });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(useDataLakeWizardStore.getState().isOpen).toBe(false);
    });

    it('lets Escape close an open select on the config step without closing the wizard', () => {
      toConfig();
      const cadence = screen.getByTestId('topic-cadence-select');
      fireEvent.click(cadence);
      expect(cadence).toHaveAttribute('aria-expanded', 'true');

      fireEvent.keyDown(cadence, { key: 'Escape' });

      expect(useDataLakeWizardStore.getState().isOpen).toBe(true);
      expect(screen.getByTestId('wizard-topic-config-step')).toBeInTheDocument();
    });

    it('hides Back while the create is running', () => {
      toConfig();
      expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
      progress({ status: 'running' });
      expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    });

    it('keeps Retry enabled after the lake exists even if its own prefix now looks taken', () => {
      prefixClash.current = { name: 'ai-lab-releases', fileTagPrefix: 'ai-lab-releases:' };
      toConfig();
      expect(screen.getByTestId('wizard-start-upload-btn')).toBeDisabled();

      progress({ status: 'error', lakeId: 'lake-1', failedStep: 'config', errorMessage: 'x' });
      expect(screen.getByTestId('wizard-start-upload-btn')).not.toBeDisabled();
    });
  });
});
