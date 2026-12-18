import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildArtifactLibraryParams, useSubscribeToArtifactVersions } from './artifacts';

type VersionsCallback = (type: string, val: { _id: string; artifactId: string }) => void;

const subscription = vi.hoisted(() => ({ callback: undefined as unknown }));

vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock('@/app/utils/react-query', () => ({
  updateAllQueryData: vi.fn(),
  useSubscribeCollection: (_collection: string, _query: unknown, callback: unknown) => {
    subscription.callback = callback;
  },
}));

describe('useSubscribeToArtifactVersions', () => {
  it('refreshes the version list and the artifact an open viewer syncs from when a version is written', () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    renderHook(() => useSubscribeToArtifactVersions('artifact_react_counter_1_0'), { wrapper });
    (subscription.callback as VersionsCallback)('write', { _id: 'v4', artifactId: 'artifact_react_counter_1_0' });

    const keys = invalidate.mock.calls.map(([filters]) => filters?.queryKey);
    expect(keys).toContainEqual(['artifactVersions', 'artifact_react_counter_1_0']);
    expect(keys).toContainEqual(['artifact', 'artifact_react_counter_1_0']);
  });
});

describe('buildArtifactLibraryParams', () => {
  it('reproduces the original library request when only a search is given', () => {
    expect(Object.fromEntries(buildArtifactLibraryParams({ search: 'chart' }, 40))).toEqual({
      limit: '20',
      offset: '40',
      sortBy: 'updatedAt',
      sortOrder: 'desc',
      search: 'chart',
    });
  });

  it('passes sort and filters through, and asks for facets on the first page only', () => {
    const query = {
      search: '',
      sortBy: 'title',
      sortOrder: 'asc',
      liveStatus: 'live',
      access: ['passphrase'],
      type: ['html'],
      projectId: 'p1',
      sessionId: 's1',
      facets: true,
    } satisfies Parameters<typeof buildArtifactLibraryParams>[0];

    expect(Object.fromEntries(buildArtifactLibraryParams(query, 0))).toEqual({
      limit: '20',
      offset: '0',
      sortBy: 'title',
      sortOrder: 'asc',
      liveStatus: 'live',
      access: 'passphrase',
      type: 'html',
      projectId: 'p1',
      sessionId: 's1',
      facets: 'true',
    });
    expect(buildArtifactLibraryParams(query, 20).has('facets')).toBe(false);
  });

  it('repeats a multi-value filter once per value', () => {
    const params = buildArtifactLibraryParams(
      { search: '', access: ['public', 'organization'], type: ['code', 'python'] },
      0
    );

    expect(params.getAll('access')).toEqual(['public', 'organization']);
    expect(params.getAll('type')).toEqual(['code', 'python']);
  });
});
