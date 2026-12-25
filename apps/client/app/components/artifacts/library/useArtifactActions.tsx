import React, { useCallback, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { ArtifactType } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useSelectedAccount } from '@client/app/components/Credits/AccountSelector';
import { usePublishShare } from '@client/app/hooks/usePublishShare';
import {
  buildArtifactPublishWiring,
  deletePublishedArtifact,
  unpublishArtifactSource,
  type ManagedArtifact,
} from '@client/app/utils/publishApi';
import { ShareWithOrganizationDialog } from '@client/app/components/artifacts/organization/ShareWithOrganizationDialog';
import { useOrgArtifactList } from '@client/app/hooks/data/orgArtifacts';
import { ArtifactDeleteDialog } from './ArtifactDeleteDialog';
import { ArtifactRenameDialog } from './ArtifactRenameDialog';
import { ArtifactUnpublishDialog } from './ArtifactUnpublishDialog';
import {
  ArtifactManageAccessModal,
  apiErrorMessage,
  useInvalidateArtifactLiveState,
  type ArtifactPageModalTarget,
} from './ArtifactManageAccessModal';
import { downloadArtifactFile } from './artifactLibraryFormat';
import { openInNewTab } from '@client/app/utils/externalLinks';

/** What the actions need to know about one artifact; the list row and the detail page both build it. */
export type ArtifactActionTarget = {
  id: string;
  title: string;
  type: ArtifactType;
  /** Also the current version's number: versions count up from 1. */
  versionCount: number;
  /** The newest live page and how many live pages there are, or null when the artifact is not published. */
  live: { url: string; viewCount: number; liveCount: number } | null;
  /** The current version's body when the caller already has it; fetched on demand otherwise. */
  content?: string;
};

type PendingDialog =
  | { kind: 'delete'; target: ArtifactActionTarget }
  | { kind: 'unpublish'; target: ArtifactActionTarget }
  | { kind: 'unpublishPage'; page: ManagedArtifact }
  | { kind: 'rename'; target: ArtifactActionTarget }
  | { kind: 'shareWithOrganization'; target: ArtifactActionTarget }
  | null;

export const displayTitle = (title: string | undefined) => title || 'Untitled artifact';
export const absoluteLiveUrl = (relativeUrl: string) => `${window.location.origin}${relativeUrl}`;

async function fetchArtifactContent(target: ArtifactActionTarget): Promise<string> {
  if (target.content !== undefined) return target.content;
  const { data } = await api.get<{ content?: { content?: string } }>(
    `/api/artifacts/${encodeURIComponent(target.id)}?includeContent=true`
  );
  return data.content?.content ?? '';
}

export type UseArtifactActionsOptions = {
  /** Whether the caller owns the artifacts it shows. A reader is offered no actions, so nothing is fetched for them. */
  isOwner: boolean;
  /** Runs after a delete lands, e.g. to leave the deleted artifact's page. */
  onDeleted?: (target: ArtifactActionTarget) => void | Promise<void>;
};

/**
 * Every action on a library artifact, shared by the /artifacts list and the /artifacts/$id page:
 * publish (the existing PublishShareModal), manage access, page settings, copy and open the live
 * link, unpublish, rename, download and delete, plus the page-row variants for live pages that have
 * no artifact (published replies, files and orphaned pages). Render `dialogs` once; the handlers open them.
 */
export function useArtifactActions({ isOwner, onDeleted }: UseArtifactActionsOptions) {
  const queryClient = useQueryClient();
  const invalidateLiveState = useInvalidateArtifactLiveState();
  const currentUser = useUser(state => state.currentUser);
  const selectedAccount = useSelectedAccount(state => state.selectedAccount);
  const activeOrg = selectedAccount && !selectedAccount.personal ? selectedAccount : null;
  // Same rule as ArtifactGallery: offer Team only for the org the server will accept.
  const teamOrg = activeOrg && String(activeOrg.id) === String(currentUser?.organizationId) ? activeOrg : null;
  const { publishAndShare, modal: publishShareModal } = usePublishShare();
  const [dialog, setDialog] = useState<PendingDialog>(null);
  const [pageModal, setPageModal] = useState<ArtifactPageModalTarget | null>(null);
  const publishingRef = useRef(false);
  const { organizations } = useOrgArtifactList({ enabled: isOwner });
  // A disabled query still returns what another page cached.
  const shareOrganizations = isOwner ? organizations : [];

  const refreshArtifact = useCallback(
    (artifactId: string) =>
      Promise.all([
        invalidateLiveState(artifactId),
        queryClient.invalidateQueries({ queryKey: ['artifact', artifactId] }),
      ]),
    [invalidateLiveState, queryClient]
  );

  const publish = useCallback(
    async (target: ArtifactActionTarget) => {
      if (!currentUser?.id) {
        toast.error('You must be signed in to publish');
        return;
      }
      if (publishingRef.current) return;
      publishingRef.current = true;
      try {
        const content = await fetchArtifactContent(target);
        if (!content) {
          toast.error('This artifact has no content to publish');
          return;
        }
        const wiring = buildArtifactPublishWiring({
          artifactId: target.id,
          type: target.type,
          content,
          title: target.title,
          userId: String(currentUser.id),
          orgId: teamOrg?.id,
        });
        publishAndShare({
          title: target.title || 'Shared artifact',
          ...(teamOrg ? { orgOption: { label: 'Team', hint: `Members of ${teamOrg.name}` } } : {}),
          ...wiring,
          publish: async (visibility, opts) => {
            const result = await wiring.publish(visibility, opts);
            void refreshArtifact(target.id);
            return result;
          },
          // The dialog can set a gate or change visibility after publishing; refresh once more on close.
          onClose: () => void refreshArtifact(target.id),
        });
      } catch (err) {
        toast.error(apiErrorMessage(err, 'Could not load this artifact to publish'));
      } finally {
        publishingRef.current = false;
      }
    },
    [currentUser, teamOrg, publishAndShare, refreshArtifact]
  );

  const copyLiveLink = useCallback(async (target: ArtifactActionTarget) => {
    if (!target.live) return;
    try {
      await navigator.clipboard.writeText(absoluteLiveUrl(target.live.url));
      toast.success('Link copied');
    } catch {
      toast.error('Could not copy the link');
    }
  }, []);

  const openLivePage = useCallback((target: ArtifactActionTarget) => {
    if (target.live) openInNewTab(absoluteLiveUrl(target.live.url));
  }, []);

  const download = useCallback(async (target: ArtifactActionTarget) => {
    try {
      const content = await fetchArtifactContent(target);
      downloadArtifactFile({ title: target.title, type: target.type, content });
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Could not download this artifact'));
    }
  }, []);

  const unpublishMutation = useMutation({
    mutationFn: (target: ArtifactActionTarget) => unpublishArtifactSource(target.id),
    onSuccess: () => {
      toast.success('Unpublished. The live link no longer works.');
      setDialog(null);
    },
    onError: (err: unknown) => toast.error(apiErrorMessage(err, 'Could not unpublish')),
    // Pages go down one at a time, so a failure part way still changed the live state.
    onSettled: (_data, _err, target) => void refreshArtifact(target.id),
  });

  // A page row has no artifact behind it, so only that one page goes down.
  const unpublishPageMutation = useMutation({
    mutationFn: (page: ManagedArtifact) => deletePublishedArtifact(page.publicId),
    onSuccess: () => {
      toast.success('Unpublished. The live link no longer works.');
      setDialog(null);
    },
    onError: (err: unknown) => toast.error(apiErrorMessage(err, 'Could not unpublish')),
    onSettled: () => void invalidateLiveState(null),
  });

  const deleteMutation = useMutation({
    mutationFn: ({ target, unpublish }: { target: ArtifactActionTarget; unpublish: boolean }) =>
      api.delete(`/api/artifacts/${encodeURIComponent(target.id)}`, { data: { unpublish } }),
    onSuccess: async (_data, { target }) => {
      toast.success(`Deleted "${displayTitle(target.title)}"`);
      setDialog(null);
      void invalidateLiveState(target.id);
      // The target carries no sessionId, so every notebook's artifact list refetches.
      void queryClient.invalidateQueries({ queryKey: ['session-artifacts'] });
      // Leave a page showing the artifact before dropping its query, or the page refetches it and gets a 404.
      await onDeleted?.(target);
      queryClient.removeQueries({ queryKey: ['artifact', target.id] });
    },
    onError: (err: unknown, { target, unpublish }) => {
      toast.error(apiErrorMessage(err, 'Could not delete this artifact'));
      // Some live pages may have gone down before the failure.
      if (unpublish) void refreshArtifact(target.id);
    },
  });

  const renameMutation = useMutation({
    mutationFn: ({ target, title }: { target: ArtifactActionTarget; title: string }) =>
      api.put(`/api/artifacts/${encodeURIComponent(target.id)}`, { title }),
    // Waits for the refetch so the new title is on screen when the toast says it is renamed.
    onSuccess: async (_data, { target }) => {
      await Promise.all([
        refreshArtifact(target.id),
        queryClient.invalidateQueries({ queryKey: ['session-artifacts'] }),
      ]);
      toast.success('Renamed');
      setDialog(null);
    },
    onError: (err: unknown) => toast.error(apiErrorMessage(err, 'Could not rename this artifact')),
  });

  // isPending reaches the confirm button a render late, so a double-click would send the request twice;
  // the second one then fails (404 on delete and unpublish) and toasts an error for an action that worked.
  const confirmingRef = useRef(false);
  const confirmOnce = (run: () => Promise<unknown>) => {
    if (confirmingRef.current) return;
    confirmingRef.current = true;
    // Each mutation's onError already toasts the failure.
    run()
      .catch(() => undefined)
      .finally(() => {
        confirmingRef.current = false;
      });
  };

  const closeDialog = () => setDialog(null);
  const deleteTarget = dialog?.kind === 'delete' ? dialog.target : null;
  const renameTarget = dialog?.kind === 'rename' ? dialog.target : null;
  const shareTarget = dialog?.kind === 'shareWithOrganization' ? dialog.target : null;

  const dialogs = (
    <>
      {publishShareModal}
      <ArtifactManageAccessModal target={pageModal} onClose={() => setPageModal(null)} />
      <ArtifactDeleteDialog
        open={dialog?.kind === 'delete'}
        title={displayTitle(deleteTarget?.title)}
        versionCount={deleteTarget?.versionCount ?? 1}
        liveViewCount={deleteTarget?.live ? deleteTarget.live.viewCount : null}
        liveCount={deleteTarget?.live?.liveCount}
        pending={deleteMutation.isPending}
        onCancel={closeDialog}
        onConfirm={({ unpublish }) =>
          deleteTarget && confirmOnce(() => deleteMutation.mutateAsync({ target: deleteTarget, unpublish }))
        }
      />
      <ArtifactUnpublishDialog
        open={dialog?.kind === 'unpublish' || dialog?.kind === 'unpublishPage'}
        title={displayTitle(dialog?.kind === 'unpublishPage' ? dialog.page.title : dialog?.target.title)}
        hasArtifact={dialog?.kind !== 'unpublishPage'}
        pending={unpublishMutation.isPending || unpublishPageMutation.isPending}
        onCancel={closeDialog}
        onConfirm={() => {
          if (dialog?.kind === 'unpublish') {
            const { target } = dialog;
            confirmOnce(() => unpublishMutation.mutateAsync(target));
          }
          if (dialog?.kind === 'unpublishPage') {
            const { page } = dialog;
            confirmOnce(() => unpublishPageMutation.mutateAsync(page));
          }
        }}
      />
      <ArtifactRenameDialog
        open={dialog?.kind === 'rename'}
        currentTitle={renameTarget?.title ?? ''}
        pending={renameMutation.isPending}
        onCancel={closeDialog}
        onSave={title => renameTarget && confirmOnce(() => renameMutation.mutateAsync({ target: renameTarget, title }))}
      />
      {shareTarget && shareOrganizations.length > 0 && (
        <ShareWithOrganizationDialog
          artifact={{ id: shareTarget.id, title: displayTitle(shareTarget.title), version: shareTarget.versionCount }}
          organizations={shareOrganizations}
          onClose={closeDialog}
        />
      )}
    </>
  );

  return {
    publish,
    copyLiveLink,
    openLivePage,
    download,
    manageAccess: (target: ArtifactActionTarget) =>
      setPageModal({ kind: 'artifact', artifactId: target.id, mode: 'access' }),
    pageSettings: (target: ArtifactActionTarget) =>
      setPageModal({ kind: 'artifact', artifactId: target.id, mode: 'settings' }),
    managePageAccess: (page: ManagedArtifact) => setPageModal({ kind: 'page', page, mode: 'access' }),
    openPageSettings: (page: ManagedArtifact) => setPageModal({ kind: 'page', page, mode: 'settings' }),
    requestUnpublishPage: (page: ManagedArtifact) => setDialog({ kind: 'unpublishPage', page }),
    requestUnpublish: (target: ArtifactActionTarget) => setDialog({ kind: 'unpublish', target }),
    requestDelete: (target: ArtifactActionTarget) => setDialog({ kind: 'delete', target }),
    requestRename: (target: ArtifactActionTarget) => setDialog({ kind: 'rename', target }),
    /** False when the caller is in no organization that has sharing turned on. */
    canShareWithOrganization: shareOrganizations.length > 0,
    requestShareWithOrganization: (target: ArtifactActionTarget) =>
      setDialog({ kind: 'shareWithOrganization', target }),
    dialogs,
  };
}

export type ArtifactActions = ReturnType<typeof useArtifactActions>;
