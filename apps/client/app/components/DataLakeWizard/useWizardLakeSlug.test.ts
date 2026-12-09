// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { useWizardLakeSlug } from '@client/app/components/DataLakeWizard/useWizardLakeSlug';

const slugPreview = vi.fn();

vi.mock('@client/app/hooks/data/dataLakes', () => ({
  activeOrgId: () => undefined,
  useDataLakeSlugPreview: (...args: unknown[]) => slugPreview(...args),
}));

describe('useWizardLakeSlug', () => {
  beforeEach(() => {
    slugPreview.mockReset();
    slugPreview.mockReturnValue({ data: { slug: 'qa-explore-1' } });
    useDataLakeWizardStore.getState().resetWizard();
    act(() => useDataLakeWizardStore.getState().setConfig({ name: 'qa-explore' }));
  });

  it('asks the server for the slug while the lake does not exist yet', () => {
    renderHook(() => useWizardLakeSlug());

    expect(slugPreview).toHaveBeenLastCalledWith('qa-explore', undefined, true);
  });

  it('shows the created lake slug and stops previewing once the topic create has made the lake', () => {
    const { result } = renderHook(() => useWizardLakeSlug());

    act(() => useDataLakeWizardStore.getState().updateTopicProgress({ lakeId: 'lake-1', lakeSlug: 'qa-explore' }));

    expect(result.current).toBe('qa-explore');
    expect(slugPreview).toHaveBeenLastCalledWith('qa-explore', undefined, false);
  });
});
