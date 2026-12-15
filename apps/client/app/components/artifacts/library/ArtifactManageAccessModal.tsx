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

/** Everything that shows an artifact's live state: the library, this artifact's pages, and the Live Artifacts tab. */
export function useInvalidateArtifactLiveState() {
  const queryClient = useQueryClient();
  return (artifactId: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['artifact-library'] }),
      queryClient.invalidateQueries({ queryKey: artifactLivePagesQueryKey(artifactId) }),
      queryClient.invalidateQueries({ queryKey: ['published-artifacts', 'mine'] }),
    ]);
}

export type ArtifactManageAccessModalProps = {
  /** The library artifact's `id`; null keeps the modal closed. */
  artifactId: string | null;
  onClose: () => void;
};

/**
 * "Manage access..." for a library artifact: its newest live page in the same PublishedArtifactSettings
 * panel the Live Artifacts grid opens, with the same mutations.
 */
export function ArtifactManageAccessModal({ artifactId, onClose }: ArtifactManageAccessModalProps) {
  const { data: livePages, isPending, error } = useArtifactLivePages(artifactId);
  const page = livePages?.pages[0];

  return (
    <Modal open={artifactId !== null} onClose={onClose}>
      <ModalDialog
        layout="center"
        aria-labelledby="artifact-manage-access-title"
        data-testid="artifact-manage-access-modal"
        sx={{ width: 'min(720px, calc(100vw - 32px))', maxHeight: 'calc(100vh - 64px)', overflow: 'auto' }}
      >
        <ModalClose data-testid="artifact-manage-access-close" />
        <Typography id="artifact-manage-access-title" level="title-md" sx={{ pr: 4, overflowWrap: 'anywhere' }}>
          {page?.title ?? 'Manage access'}
        </Typography>
        {isPending ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
            <CircularProgress size="sm" />
          </Box>
        ) : error ? (
          <Alert color="danger">Could not load this artifact&apos;s live page.</Alert>
        ) : !page || !artifactId ? (
          <Alert color="neutral">This artifact is no longer published.</Alert>
        ) : (
          <ManagedPageSettings artifactId={artifactId} page={page} onDeleted={onClose} />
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
  onSuccess: () => void
) {
  return useMutation({
    mutationFn: run,
    onSuccess: (_data, value) => {
      toast.success(success(value));
      onSuccess();
    },
    onError: (err: unknown) => toast.error(apiErrorMessage(err, failure)),
  });
}

function ManagedPageSettings({
  artifactId,
  page,
  onDeleted,
}: {
  artifactId: string;
  page: ManagedArtifact;
  onDeleted: () => void;
}) {
  const queryClient = useQueryClient();
  const invalidateLiveState = useInvalidateArtifactLiveState();
  const invalidate = () => void invalidateLiveState(artifactId);
  const [sharingOpen, setSharingOpen] = useState(true);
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
    invalidate
  );
  const commentsMut = useToastMutation(
    (on: boolean) => updatePublishedCommentPolicy(publicId, on ? 'open' : 'none'),
    on => (on ? 'Comments enabled' : 'Comments turned off'),
    'Failed to update comments',
    invalidate
  );
  const agentUpdatesMut = useToastMutation(
    (on: boolean) => setAgentUpdatePermission(publicId, on),
    on => (on ? 'Agents can update this page' : 'Agent updates now ask you first'),
    'Failed to update agent permission',
    invalidate
  );
  const restoreMut = useToastMutation(
    () => restorePreviousVersion(publicId),
    () => 'Restored the previous version',
    'Restore failed',
    invalidate
  );
  const refreshMut = useToastMutation(
    () => refreshPublishedFromSource(page),
    () => 'Refreshed from source - a new version is live',
    'Refresh failed',
    invalidate
  );
  const tagsMut = useToastMutation(
    async (tags: string[]) => {
      await updatePublishedTags(publicId, tags);
      void queryClient.invalidateQueries({ queryKey: ['publish-tag-vocabulary'] });
    },
    () => 'Tags updated',
    'Failed to update tags',
    invalidate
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
    queryClient.setQueryData<ArtifactLivePages>(artifactLivePagesQueryKey(artifactId), current =>
      withPageGate(current, publicId, gate)
    );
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
