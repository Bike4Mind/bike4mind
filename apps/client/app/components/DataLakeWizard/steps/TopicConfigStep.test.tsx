import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import TopicConfigStep, { DRAFT_SCHEDULE_NOTICE } from './TopicConfigStep';

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => nav.navigate }));

const prefixClash = vi.hoisted(() => ({ current: undefined as { name: string; fileTagPrefix: string } | undefined }));
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useDuplicatePrefixLake: () => prefixClash.current,
}));
vi.mock('@client/app/hooks/data/useWizardIdentityPreview', () => ({
  useWizardIdentityPreview: () => ({ isAutoPrefix: false, suggestedTagPrefix: undefined, heldTypedPrefix: false }),
}));
vi.mock('@client/app/components/DataLakeWizard/useWizardLakeSlug', () => ({
  useWizardLakeSlug: () => 'ai-lab-releases',
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const renderStep = (onRetry = vi.fn(), onDone = vi.fn()) =>
  render(
    <TestWrapper>
      <TopicConfigStep onRetry={onRetry} onDone={onDone} />
    </TestWrapper>
  );

describe('TopicConfigStep', () => {
  beforeEach(() => {
    prefixClash.current = undefined;
    nav.navigate.mockClear();
    const store = useDataLakeWizardStore.getState();
    store.openWizard();
    store.setCreateSource('topic');
    store.applyTopicTemplate('aiLabReleases');
    store.setConfig({ tagPrefix: 'ai-lab-releases:' });
  });

  afterEach(() => {
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('summarises cadence, depth, ceiling and payer', () => {
    renderStep();
    expect(screen.getByTestId('topic-create-summary-line').textContent).toBe(
      'Daily, standard depth, up to $0.25 per run, paid by you.'
    );
  });

  it('says scheduled runs wait for go-live only when the lake stays a draft with a schedule', () => {
    renderStep();
    expect(screen.queryByTestId('topic-draft-schedule-notice')).toBeNull();

    fireEvent.click(screen.getByTestId('topic-golive-draft-radio'));
    expect(screen.getByTestId('topic-draft-schedule-notice').textContent).toBe(DRAFT_SCHEDULE_NOTICE);

    act(() => useDataLakeWizardStore.getState().setTopic({ cadence: 'off' }));
    expect(screen.queryByTestId('topic-draft-schedule-notice')).toBeNull();
  });

  it('lists the sub-daily schedules and disables the ones under 6 hours for web search', () => {
    renderStep();
    fireEvent.click(screen.getByTestId('topic-cadence-select'));
    expect(screen.getByTestId('topic-cadence-option-hourly').getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('topic-cadence-option-every_4_hours').getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('topic-cadence-option-every_6_hours').getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByTestId('topic-cadence-option-every_8_hours').textContent).toBe('Every 8 hours');
  });

  it('enables the sub-6-hour schedules when the topic source is a feed', () => {
    act(() => useDataLakeWizardStore.getState().setTopic({ source: 'feed' }));
    renderStep();
    fireEvent.click(screen.getByTestId('topic-cadence-select'));
    expect(screen.getByTestId('topic-cadence-option-hourly').getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByTestId('topic-cadence-option-every_4_hours').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('lets the floor note receive hover and keeps the schedule when a disabled label is clicked', () => {
    renderStep();
    const before = screen.getByTestId('topic-cadence-select').textContent;
    fireEvent.click(screen.getByTestId('topic-cadence-select'));
    const label = screen.getByTestId('topic-cadence-option-hourly').querySelector('span') as HTMLElement;
    expect(getComputedStyle(label).pointerEvents).toBe('auto');
    fireEvent.click(label);
    expect(screen.getByTestId('topic-cadence-select').textContent).toBe(before);
  });

  it('keeps the tag prefix under More options', () => {
    renderStep();
    expect(screen.queryByTestId('config-tag-prefix-input')).toBeNull();
    fireEvent.click(screen.getByTestId('topic-more-options-btn'));
    expect(screen.getByTestId('config-tag-prefix-input').querySelector('input')).toHaveValue('ai-lab-releases:');
  });

  it('opens More options on its own when the prefix has a problem', () => {
    prefixClash.current = { name: 'Other', fileTagPrefix: 'ai-lab-releases:' };
    renderStep();
    expect(screen.getByTestId('config-tag-prefix-input')).toBeInTheDocument();
  });

  it('shows the failed step inline with a retry', () => {
    const onRetry = vi.fn();
    act(() =>
      useDataLakeWizardStore.getState().updateTopicProgress({
        status: 'error',
        lakeId: 'lake-1',
        failedStep: 'config',
        errorMessage: 'The lake was created, but saving its research setup failed.',
      })
    );
    renderStep(onRetry);

    expect(screen.getByTestId('topic-create-error').textContent).toContain('saving its research setup failed');
    fireEvent.click(screen.getByTestId('topic-create-retry-btn'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('describes Start empty without a research summary', () => {
    act(() => useDataLakeWizardStore.getState().applyTopicTemplate('startEmpty'));
    renderStep();
    expect(screen.queryByTestId('topic-create-summary-line')).toBeNull();
    expect(screen.queryByTestId('topic-cadence-select')).toBeNull();
    expect(screen.getByTestId('topic-create-summary').textContent).toContain('no research');
  });

  it('locks the go-live radios once the lake exists', () => {
    renderStep();
    expect(screen.getByTestId('topic-golive-live-radio')).not.toBeDisabled();

    act(() =>
      useDataLakeWizardStore
        .getState()
        .updateTopicProgress({ status: 'error', lakeId: 'lake-1', lakeStatus: 'draft', failedStep: 'goLive' })
    );
    expect(screen.getByTestId('topic-golive-live-radio')).toBeDisabled();
    expect(screen.getByTestId('topic-golive-draft-radio')).toBeDisabled();
  });

  it('reports the real lake status in the draft notice once the lake exists', () => {
    renderStep();
    act(() => useDataLakeWizardStore.getState().updateTopicProgress({ lakeId: 'lake-1', lakeStatus: 'active' }));
    act(() => useDataLakeWizardStore.getState().setTopic({ goLive: false }));
    expect(screen.queryByTestId('topic-draft-schedule-notice')).toBeNull();

    act(() => useDataLakeWizardStore.getState().updateTopicProgress({ lakeStatus: 'draft' }));
    expect(screen.getByTestId('topic-draft-schedule-notice')).toBeInTheDocument();
  });

  it('Done closes the manager and opens the new lake on What is new', () => {
    const onDone = vi.fn(() => useDataLakeWizardStore.getState().resetWizard());
    act(() => {
      useDataLakeWizardStore.getState().openManager();
      useDataLakeWizardStore.getState().updateTopicProgress({ status: 'complete', lakeId: 'lake-1' });
    });
    renderStep(vi.fn(), onDone);

    fireEvent.click(screen.getByTestId('topic-create-done-btn'));

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(useDataLakeWizardStore.getState().isManagerOpen).toBe(false);
    expect(nav.navigate).toHaveBeenCalledWith({
      to: '/lakes/$lakeId',
      params: { lakeId: 'lake-1' },
      search: { tab: 'new' },
    });
  });

  it('Done without a lake id only resets the wizard', () => {
    const onDone = vi.fn();
    act(() => {
      useDataLakeWizardStore.getState().openManager();
      useDataLakeWizardStore.getState().updateTopicProgress({ status: 'complete' });
    });
    renderStep(vi.fn(), onDone);

    fireEvent.click(screen.getByTestId('topic-create-done-btn'));

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(useDataLakeWizardStore.getState().isManagerOpen).toBe(true);
    expect(nav.navigate).not.toHaveBeenCalled();
  });
});
