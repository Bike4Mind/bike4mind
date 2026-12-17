import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Box, CircularProgress, Modal, ModalClose, ModalDialog, Typography } from '@mui/joy';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import type { PublishVisibility } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import {
  deletePublishedArtifact,
  fetchMyTagVocabulary,
  fetchPublishedExport,
  refreshPublishedFromSource,
  restorePreviousVersion,
  setAgentUpdatePermission,
  toArtifactSharePath,
  updatePublishedCommentPolicy,
  updatePublishedTags,
  updatePublishedVisibility,
  type ManagedArtifact,
  type PublishAccessGateRead,
} from '@client/app/utils/publishApi';
import { EXPORT_CONTENT_TYPE, exportFilename } from '@client/app/utils/publishExport';
import { downloadData } from '@client/app/utils/download';
import { printHtmlForPdf } from '@client/app/utils/printToPdf';
import { PublishedArtifactSettings } from '@client/app/components/ProfileModal/PublishedArtifactSettings';

export function apiErrorMessage(err: unknown, fallback: string): string {
  if (isAxiosError(err)) return (err.response?.data as { error?: string })?.error || err.message || fallback;
  return err instanceof Error ? err.message : fallback;
}

/** The caller's live pages published from one library artifact, newest first. Owner-scoped server-side. */
export const artifactLivePagesQueryKey = (artifactId: string) => ['artifact-live-pages', artifactId] as const;

export type ArtifactLivePages = {
  /** The first listing page only, newest first. */
  pages: ManagedArtifact[];
  /** Every live page, past the listing limit: what an unpublish takes down. */
  total: number;
};

/** The cached live pages with one page's gate badge updated; `total` is untouched, since a gate never changes it. */
export function withPageGate(
  current: ArtifactLivePages | undefined,
  publicId: string,
  gate: PublishAccessGateRead
): ArtifactLivePages | undefined {
  if (!current) return current;
  return {
    ...current,
    pages: current.pages.map(row => (row.publicId === publicId ? { ...row, gateKind: gate?.kind } : row)),
  };
}

export async function fetchArtifactLivePages(artifactId: string): Promise<ArtifactLivePages> {
  const { data } = await api.get<{ artifacts?: ManagedArtifact[]; total?: number }>(
    `/api/publish/artifacts?sourceArtifactId=${encodeURIComponent(artifactId)}`
  );
  const pages = data.artifacts ?? [];
  return { pages, total: data.total ?? pages.length };
}

export function useArtifactLivePages(artifactId: string | null) {
  return useQuery({
    queryKey: artifactLivePagesQueryKey(artifactId ?? ''),
    queryFn: () => fetchArtifactLivePages(artifactId ?? ''),
    enabled: Boolean(artifactId),
  });
}

/** Everything that shows an artifact's live state: the library, this artifact's pages, and the publish list API cache. */
export function useInvalidateArtifactLiveState() {
  const queryClient = useQueryClient();
  /** `artifactId` null: a live page with no library artifact behind it. */
  return (artifactId: string | null) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['artifact-library'] }),
      ...(artifactId ? [queryClient.invalidateQueries({ queryKey: artifactLivePagesQueryKey(artifactId) })] : []),
      queryClient.invalidateQueries({ queryKey: ['published-artifacts', 'mine'] }),
    ]);
}

/**
 * What the modal manages: a library artifact's newest live page (fetched), or one live page the
 * list already holds (a published reply, file or orphaned page). `settings` opens Page settings,
 * the old Live Artifacts panel with its stats header; `access` opens it with sharing expanded.
 */
export type ArtifactPageModalTarget =
  | { kind: 'artifact'; artifactId: string; mode: 'access' | 'settings' }
  | { kind: 'page'; page: ManagedArtifact; mode: 'access' | 'settings' };

export type ArtifactManageAccessModalProps = {
  /** Null keeps the modal closed. */
  target: ArtifactPageModalTarget | null;
  onClose: () => void;
};

const formatCount = (count: number | undefined, singular: string, plural: string) =>
  `${(count ?? 0).toLocaleString()} ${count === 1 ? singular : plural}`;

/** `<title> · N views · N saves · N searches`, then the most-searched places when there are any. */
export function PageSettingsHeader({ page }: { page: ManagedArtifact }) {
  const topPlaces = page.topSearchTerms ?? [];
  return (
    <Box sx={{ pr: 4 }} data-testid="artifact-page-settings-header">
      <Typography level="body-sm" textColor="text.tertiary" sx={{ overflowWrap: 'anywhere' }}>
        {[
          page.title,
          formatCount(page.viewCount, 'view', 'views'),
          formatCount(page.saveImageCount, 'save', 'saves'),
          formatCount(page.searchCount, 'search', 'searches'),
        ].join(' \u00b7 ')}
      </Typography>
      {topPlaces.length > 0 && (
        <Typography level="body-xs" textColor="text.tertiary" data-testid="artifact-page-settings-top-places">
          Top places: {topPlaces.map(place => `${place.term} (${place.count})`).join(', ')}
        </Typography>
      )}
    </Box>
  );
}

/**
 * "Manage access..." and "Page settings..." for a library row: the same PublishedArtifactSettings
 * panel the Live Artifacts tab used, with the same mutations.
 */
export function ArtifactManageAccessModal({ target, onClose }: ArtifactManageAccessModalProps) {
  const artifactId = target?.kind === 'artifact' ? target.artifactId : null;
  const { data: livePages, isPending, error } = useArtifactLivePages(artifactId);
  const page = target?.kind === 'page' ? target.page : livePages?.pages[0];
  const loading = target?.kind === 'artifact' && isPending;
  const isSettings = target?.mode === 'settings';

  return (
    <Modal open={target !== null} onClose={onClose}>
      <ModalDialog
        layout="center"
        aria-labelledby="artifact-manage-access-title"
        data-testid={isSettings ? 'artifact-page-settings-modal' : 'artifact-manage-access-modal'}
        sx={{ width: 'min(720px, calc(100vw - 32px))', maxHeight: 'calc(100vh - 64px)', overflow: 'auto' }}
      >
        <ModalClose data-testid="artifact-manage-access-close" />
        <Typography id="artifact-manage-access-title" level="title-md" sx={{ pr: 4, overflowWrap: 'anywhere' }}>
          {isSettings ? 'Page settings' : (page?.title ?? 'Manage access')}
        </Typography>
        {isSettings && page && <PageSettingsHeader page={page} />}
        {loading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
            <CircularProgress size="sm" />
          </Box>
        ) : target?.kind === 'artifact' && error ? (
          <Alert color="danger">Could not load this artifact&apos;s live page.</Alert>
        ) : !page || !target ? (
          <Alert color="neutral">This artifact is no longer published.</Alert>
        ) : (
          <ManagedPageSettings
            // A new target remounts the panel, so its local state never leaks across pages.
            key={`${target.kind}:${page.publicId}`}
            artifactId={artifactId}
            initialPage={page}
            sharingInitiallyOpen={!isSettings}
            onDeleted={onClose}
          />
        )}
      </ModalDialog>
    </Modal>
  );
}

/** A settings mutation that toasts its outcome and refreshes every view of the live state on success. */
function useToastMutation<T>(
  run: (value: T) => Promise<unknown>,
  success: (value: T) => string,
  failure: string,
  onSuccess: (value: T) => void
) {
  return useMutation({
    mutationFn: run,
    onSuccess: (_data, value) => {
      toast.success(success(value));
      onSuccess(value);
    },
    onError: (err: unknown) => toast.error(apiErrorMessage(err, failure)),
  });
}

/** Patches a page the list handed in, since a library refetch does not reach this panel's copy. */
type PagePatch = Partial<Pick<ManagedArtifact, 'visibility' | 'commentPolicy' | 'agentUpdatePermission' | 'tags'>>;

function ManagedPageSettings({
  artifactId,
  initialPage,
  sharingInitiallyOpen,
  onDeleted,
}: {
  /** The library artifact the page was published from; null for a page with no artifact row. */
  artifactId: string | null;
  initialPage: ManagedArtifact;
  sharingInitiallyOpen: boolean;
  onDeleted: () => void;
}) {
  const queryClient = useQueryClient();
  const invalidateLiveState = useInvalidateArtifactLiveState();
  const [localPage, setLocalPage] = useState(initialPage);
  // An artifact's page comes from the live-pages query, which refetches; a page row's copy is local.
  const page = artifactId ? initialPage : localPage;
  const invalidate = (patch?: PagePatch) => {
    if (patch && !artifactId) setLocalPage(current => ({ ...current, ...patch }));
    void invalidateLiveState(artifactId);
  };
  const [sharingOpen, setSharingOpen] = useState(sharingInitiallyOpen);
  const [exporting, setExporting] = useState<string | null>(null);
  const { publicId } = page;
  const sharePath = toArtifactSharePath(page.tier, page.scopeId, page.slug);

  const { data: tagVocabulary = [] } = useQuery({
    queryKey: ['publish-tag-vocabulary'] as const,
    queryFn: fetchMyTagVocabulary,
    staleTime: 5 * 60_000,
  });

  const visibilityMut = useToastMutation(
    (visibility: PublishVisibility) => updatePublishedVisibility(publicId, visibility),
    () => 'Visibility updated',
    'Failed to update visibility',
    visibility => invalidate({ visibility })
  );
  const commentsMut = useToastMutation(
    (on: boolean) => updatePublishedCommentPolicy(publicId, on ? 'open' : 'none'),
    on => (on ? 'Comments enabled' : 'Comments turned off'),
    'Failed to update comments',
    on => invalidate({ commentPolicy: on ? 'open' : 'none' })
  );
  const agentUpdatesMut = useToastMutation(
    (on: boolean) => setAgentUpdatePermission(publicId, on),
    on => (on ? 'Agents can update this page' : 'Agent updates now ask you first'),
    'Failed to update agent permission',
    on => invalidate({ agentUpdatePermission: on ? { visibility: page.visibility } : null })
  );
  const restoreMut = useToastMutation(
    () => restorePreviousVersion(publicId),
    () => 'Restored the previous version',
    'Restore failed',
    () => invalidate()
  );
  const refreshMut = useToastMutation(
    () => refreshPublishedFromSource(page),
    () => 'Refreshed from source - a new version is live',
    'Refresh failed',
    () => invalidate()
  );
  const tagsMut = useToastMutation(
    async (tags: string[]) => {
      await updatePublishedTags(publicId, tags);
      void queryClient.invalidateQueries({ queryKey: ['publish-tag-vocabulary'] });
    },
    () => 'Tags updated',
    'Failed to update tags',
    tags => invalidate({ tags })
  );
  const deleteMut = useMutation({
    mutationFn: () => deletePublishedArtifact(publicId),
    onSuccess: () => {
      toast.success('Unpublished. The live link no longer works.');
      invalidate();
      onDeleted();
    },
    onError: (err: unknown) => toast.error(apiErrorMessage(err, 'Failed to unpublish')),
  });

  const busy = [visibilityMut, commentsMut, agentUpdatesMut, restoreMut, refreshMut, tagsMut, deleteMut].some(
    mutation => mutation.isPending
  );

  const runExport = async (format: 'md' | 'html', action: 'copy' | 'download') => {
    const key = `${publicId}:${format}`;
    setExporting(key);
    try {
      const content = await fetchPublishedExport(sharePath, format);
      if (action === 'copy') {
        await navigator.clipboard.writeText(content);
        toast.success('Markdown copied');
      } else {
        downloadData(content, exportFilename(page.title, format), EXPORT_CONTENT_TYPE[format]);
      }
    } catch (err) {
      toast.error(apiErrorMessage(err, format === 'md' ? 'Could not copy as Markdown' : 'Could not save as HTML'));
    } finally {
      setExporting(current => (current === key ? null : current));
    }
  };

  const runPrint = async () => {
    const key = `${publicId}:pdf`;
    setExporting(key);
    try {
      printHtmlForPdf(await fetchPublishedExport(sharePath, 'html'));
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Could not open the print view'));
    } finally {
      setExporting(current => (current === key ? null : current));
    }
  };

  // A gate edit patches only what the badge reads; a full refetch here could unmount the panel while
  // it still shows a show-once passphrase, so the library and Live tab refresh without this query.
  const onGateChange = (gate: PublishAccessGateRead) => {
    if (artifactId) {
      queryClient.setQueryData<ArtifactLivePages>(artifactLivePagesQueryKey(artifactId), current =>
        withPageGate(current, publicId, gate)
      );
    } else {
      setLocalPage(current => ({ ...current, gateKind: gate?.kind }));
    }
    void queryClient.invalidateQueries({ queryKey: ['artifact-library'] });
    void queryClient.invalidateQueries({ queryKey: ['published-artifacts', 'mine'] });
  };

  return (
    <PublishedArtifactSettings
      artifact={page}
      url={`${window.location.origin}${sharePath}`}
      tagVocabulary={tagVocabulary.map(tag => tag.tag)}
      busy={busy}
      exporting={exporting}
      refreshing={refreshMut.isPending}
      sharingOpen={sharingOpen}
      onToggleSharing={() => setSharingOpen(open => !open)}
      onGateChange={onGateChange}
      onTagsChange={tags => tagsMut.mutate(tags)}
      onVisibilityChange={visibility => visibilityMut.mutate(visibility)}
      onCommentsChange={on => commentsMut.mutate(on)}
      onAgentUpdatesChange={on => agentUpdatesMut.mutate(on)}
      onExport={(format, action) => void runExport(format, action)}
      onPrint={() => void runPrint()}
      onRefresh={() => refreshMut.mutate(undefined)}
      onRestore={() => restoreMut.mutate(undefined)}
      onDelete={() => deleteMut.mutate()}
    />
  );
}

export default ArtifactManageAccessModal;
