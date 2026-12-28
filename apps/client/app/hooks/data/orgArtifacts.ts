import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import type {
  OrgArtifactAccessChange,
  OrgArtifactAccessResponse,
  OrgArtifactChangeResponse,
  OrgArtifactListResponse,
  OrgArtifactPreviewRequest,
  OrgArtifactPreviewResponse,
  OrgArtifactReadResponse,
  OrgArtifactShareRequest,
  OrgArtifactUpdateRequest,
} from '@bike4mind/common';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';
import { getServerErrorField } from '@client/app/utils/error';

const BASE = '/api/org-artifacts';
const pathOf = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

const orgArtifactKeys = {
  lists: ['org-artifacts'] as const,
  list: (deleted: boolean) => ['org-artifacts', { deleted }] as const,
  read: (id: string) => ['org-artifact', id] as const,
  access: (id: string) => ['org-artifact-access', id] as const,
};

/** The server also answers "not found" when the caller has no access. */
export const isNotFoundError = (error: unknown): boolean => isAxiosError(error) && error.response?.status === 404;

/** The version being replaced or undone is no longer the current one. */
export const isVersionReplacedError = (error: unknown): boolean =>
  isAxiosError(error) &&
  (error.response?.data as { errorCode?: unknown } | undefined)?.errorCode === 'org_artifact_version_replaced';

const retryUnlessAnswered = (failureCount: number, error: unknown) =>
  failureCount < 2 && !(isAxiosError(error) && error.response !== undefined && error.response.status < 500);

/**
 * Organization artifacts the caller can open, with the organizations they can share with now. The whole
 * feature answers 404 while it was never turned on; `isHidden` is true then, and nothing about it shows.
 * Neither flag is true while loading or after a failure.
 */
export function useOrgArtifactList({ deleted = false, enabled = true }: { deleted?: boolean; enabled?: boolean } = {}) {
  const query = useInfiniteQuery({
    queryKey: orgArtifactKeys.list(deleted),
    initialPageParam: 1,
    queryFn: async ({ pageParam }): Promise<OrgArtifactListResponse | null> => {
      try {
        const { data } = await api.get<OrgArtifactListResponse>(`${BASE}?page=${pageParam}&deleted=${deleted}`);
        return data;
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },
    getNextPageParam: (lastPage, _pages, lastPageParam) => (lastPage?.hasMore ? lastPageParam + 1 : undefined),
    enabled,
    staleTime: 30_000,
    retry: retryUnlessAnswered,
  });
  const pages = query.data?.pages;
  // A copy updated between page loads moves to the top, so it can come back on a later page.
  const items = [...new Map(pages?.flatMap(page => page?.items ?? []).map(item => [item.id, item])).values()];
  return {
    ...query,
    items,
    organizations: pages?.[0]?.organizations ?? [],
    isAvailable: Boolean(pages?.[0]),
    isHidden: pages?.[0] === null,
  };
}

/** One copy as it is now. Kept only while a page shows it, so losing access leaves nothing behind. */
export function useOrgArtifact(id: string) {
  return useQuery({
    queryKey: orgArtifactKeys.read(id),
    queryFn: async () => (await api.get<OrgArtifactReadResponse>(pathOf(id))).data,
    staleTime: 10_000,
    gcTime: 0,
    refetchOnWindowFocus: true,
    retry: retryUnlessAnswered,
  });
}

/** How one of the caller's own artifacts will look as the organization's copy, and what is left out. */
export function useOrgArtifactPreview(request: OrgArtifactPreviewRequest | null) {
  return useQuery({
    queryKey: ['org-artifact-preview', request],
    queryFn: async () => (await api.post<OrgArtifactPreviewResponse>(`${BASE}/preview`, request)).data,
    enabled: request !== null,
    staleTime: 60_000,
    gcTime: 60_000,
    retry: false,
  });
}

export function useOrgArtifactAccess(id: string) {
  return useQuery({
    queryKey: orgArtifactKeys.access(id),
    queryFn: async () => (await api.get<OrgArtifactAccessResponse>(`${pathOf(id)}/access`)).data,
    gcTime: 0,
    retry: retryUnlessAnswered,
  });
}

/**
 * Version numbers of one of the caller's own artifacts, latest first. The number is sent back to name what
 * the organization gets, so it is the stored one, not a position in the list as in useArtifactVersions.
 */
export function useOwnArtifactVersionNumbers(artifactId: string | null, currentVersion: number) {
  const query = useQuery({
    queryKey: ['own-artifact-version-numbers', artifactId],
    queryFn: async () => {
      const { data } = await api.get<{ data: { version?: number }[] }>(
        `/api/artifacts/${encodeURIComponent(artifactId ?? '')}/versions`
      );
      return data.data.flatMap(row => (row.version ? [row.version] : []));
    },
    enabled: artifactId !== null,
  });
  // Older artifacts can have no stored history; the current version is always there.
  const versions = [...new Set([currentVersion, ...(query.data ?? [])])].sort((a, b) => b - a);
  return { versions, hasFailed: query.isError, retry: () => void query.refetch() };
}

/** Says why a change failed. On the mutation itself, so it still runs after the dialog or page has closed. */
const sayWhy = (fallback: string) => (error: unknown) => {
  toast.error(getServerErrorField(error) || fallback);
};

/**
 * Every change to an organization's copy. Each one refreshes what it affects, also after a refusal. Sharing
 * and updating leave showing a failure to their dialogs.
 */
export function useOrgArtifactMutations() {
  const queryClient = useQueryClient();
  const refresh = (id?: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orgArtifactKeys.lists }),
      ...(id
        ? [
            queryClient.invalidateQueries({ queryKey: orgArtifactKeys.read(id) }),
            queryClient.invalidateQueries({ queryKey: orgArtifactKeys.access(id) }),
          ]
        : []),
    ]);

  return {
    share: useMutation({
      mutationFn: async (request: OrgArtifactShareRequest) =>
        (await api.post<OrgArtifactChangeResponse>(BASE, request)).data,
      onSettled: () => refresh(),
    }),
    update: useMutation({
      mutationFn: async ({ id, ...request }: OrgArtifactUpdateRequest & { id: string }) =>
        (await api.put<OrgArtifactChangeResponse>(pathOf(id), request)).data,
      onSettled: (_data, _error, { id }) => refresh(id),
    }),
    undo: useMutation({
      mutationFn: async ({ id, version }: { id: string; version: number }) =>
        (await api.post<OrgArtifactChangeResponse>(`${pathOf(id)}/undo`, { version })).data,
      onError: sayWhy('Could not undo the update'),
      onSettled: (_data, _error, { id }) => refresh(id),
    }),
    changeAccess: useMutation({
      mutationFn: ({ id, change }: { id: string; change: OrgArtifactAccessChange }) =>
        api.put(`${pathOf(id)}/access`, change),
      onError: sayWhy('Could not change access'),
      onSettled: (_data, _error, { id }) => refresh(id),
    }),
    // Only the lists: the page still showing the copy would read it again and find it gone.
    remove: useMutation({
      mutationFn: (id: string) => api.delete(pathOf(id)),
      onError: sayWhy('Could not delete this artifact'),
      onSettled: () => refresh(),
    }),
    restore: useMutation({
      mutationFn: (id: string) => api.post(`${pathOf(id)}/restore`),
      onError: sayWhy('Could not restore this artifact'),
      onSettled: (_data, _error, id) => refresh(id),
    }),
    deleteEarlierVersions: useMutation({
      mutationFn: (id: string) => api.delete(`${pathOf(id)}/versions`),
      onError: sayWhy('Could not delete the earlier versions'),
    }),
  };
}
