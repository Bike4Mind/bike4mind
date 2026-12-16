import { useEffect, useRef } from 'react';
import type { IMessageDataToClient } from '@bike4mind/common';
import { FirstRunEvents, submittedTagPrefix } from '@bike4mind/common';
import { useLogEvent } from '@client/app/hooks/data/analytics';
import { api } from '@client/app/contexts/ApiContext';
import { useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useDataLakeWizardStore, type UploadProgress } from '@client/app/stores/useDataLakeWizardStore';
import { dataLakeKeys } from '@client/app/hooks/data/dataLakeKeys';
import { computeFileHash } from '@client/app/utils/folderTreeParser';
import { invalidateGearsStatusWhileLocked } from '@client/app/hooks/useGearsStatus';
import {
  runWithConcurrency,
  OFFLINE_MESSAGE,
  classifyUploadError,
  runBatchUpload,
  resolveCreateModeLake,
  connectPendingDriveFolder,
  zeroProgressCounts,
} from '@client/app/hooks/data/dataLakeUploadPipeline';
import { activeOrgId } from '@client/app/hooks/data/dataLakes';
import { useUser } from '@client/app/contexts/UserContext';

// Re-exported for DataLakeWizardModal's pre-flight check, which imports it from this path.
export { OFFLINE_MESSAGE };

// These observations belong to the browser upload, not the disposable wizard session.
// Done resets the wizard while ingestion continues; separate batches may finish out of order.
type PendingFileReadiness = {
  startedAt: number;
  uploadedFiles?: number;
  readyAt?: number;
};
const pendingFileReadiness = new Map<string, PendingFileReadiness>();
const READINESS_RETENTION_MS = 24 * 60 * 60 * 1000;

type LogFirstRunEvent = ReturnType<typeof useLogEvent>['mutate'];

function logFileReadiness(batchId: string, logEvent: LogFirstRunEvent): void {
  const pending = pendingFileReadiness.get(batchId);
  if (!pending?.uploadedFiles || pending.readyAt === undefined) return;
  pendingFileReadiness.delete(batchId);
  logEvent({
    type: FirstRunEvents.FILE_READY_MS,
    metadata: {
      milliseconds: Math.max(0, pending.readyAt - pending.startedAt),
      files: pending.uploadedFiles,
    },
  });
}

// ── Hashing & Deduplication ──────────────────────────────────────────────────

const HASH_CONCURRENCY = 10;
const DEDUP_BATCH_SIZE = 500;

/**
 * Hook: Compute SHA-256 hashes for all included files.
 * Runs with concurrency limit to avoid blocking the main thread too hard.
 */
export function useComputeHashes() {
  const setFileHash = useDataLakeWizardStore(s => s.setFileHash);
  const updateHashingProgress = useDataLakeWizardStore(s => s.updateHashingProgress);

  return useMutation({
    mutationFn: async () => {
      // Read allFiles from store at mutation time to avoid stale closure
      const allFiles = useDataLakeWizardStore.getState().allFiles;
      const included = allFiles.filter(f => !f.excluded && !f.contentHash);
      if (included.length === 0) return { hashed: 0 };

      updateHashingProgress({ total: included.length, completed: 0, status: 'hashing' });

      let completed = 0;

      await runWithConcurrency(included, HASH_CONCURRENCY, async file => {
        try {
          const hash = await computeFileHash(file.file);
          setFileHash(file.relativePath, hash);
          completed++;
          updateHashingProgress({ completed });
        } catch {
          // If hashing fails, skip; file will upload without dedup
          completed++;
          updateHashingProgress({ completed });
        }
      });

      updateHashingProgress({ status: 'done' });
      return { hashed: completed };
    },
    onSuccess: result => {
      toast.success(`Hashed ${result.hashed} files for deduplication`);
    },
    onError: (error: Error) => {
      updateHashingProgress({ status: 'done' });
      toast.error(error.message || 'Failed to compute file hashes');
    },
  });
}

/**
 * Hook: Check hashed files against existing uploads for duplicates.
 */
export function useCheckDuplicates() {
  const markDuplicates = useDataLakeWizardStore(s => s.markDuplicates);

  return useMutation({
    mutationFn: async () => {
      // Read allFiles from store at mutation time to avoid stale closure
      const allFiles = useDataLakeWizardStore.getState().allFiles;
      const withHash = allFiles.filter(f => !f.excluded && f.contentHash);
      if (withHash.length === 0) return { duplicateCount: 0 };

      const allDuplicates: { hash: string; fileId: string }[] = [];

      // Check in batches of 500 (API limit)
      for (let i = 0; i < withHash.length; i += DEDUP_BATCH_SIZE) {
        const batch = withHash.slice(i, i + DEDUP_BATCH_SIZE);
        const hashes = batch.map(f => f.contentHash!);

        const res = await api.post<{
          duplicates: { hash: string; fileId: string; fileName: string }[];
        }>('/api/files/check-duplicates', { hashes });

        allDuplicates.push(...res.data.duplicates);
      }

      markDuplicates(allDuplicates);
      return { duplicateCount: allDuplicates.length };
    },
    onSuccess: result => {
      if (result.duplicateCount > 0) {
        toast.warning(`Found ${result.duplicateCount} duplicate files`);
      } else {
        toast.success('No duplicate files found');
      }
    },
    onError: (error: Error) => {
      toast.error(error.message || 'Failed to check for duplicates');
    },
  });
}

// ── Batch Upload ─────────────────────────────────────────────────────────────

/**
 * Hook: Orchestrates the full batch upload flow.
 * 1. Creates data lake
 * 2. Creates batch record
 * 3. Requests presigned URLs in chunks of 100
 * 4. Uploads files to S3 with concurrency limit
 * 5. Updates progress in store
 */
export function useBatchUpload() {
  const { mutate: logEvent } = useLogEvent();
  const updateUploadProgress = useDataLakeWizardStore(s => s.updateUploadProgress);
  const setStep = useDataLakeWizardStore(s => s.setStep);
  const setRecoverableLake = useDataLakeWizardStore(s => s.setRecoverableLake);
  const queryClient = useQueryClient();
  // Lets onError's toast retry action call back into the mutation it belongs to,
  // without a circular reference to the useMutation() result being built below.
  const retryRef = useRef<() => void>(() => {});

  const mutation = useMutation({
    mutationFn: async () => {
      // Fail fast instead of letting the request go out and eventually reject -
      // matches the check in DataLakeWizardModal's handleStartUpload, which
      // catches the initial click; this one catches a retry from the error
      // toast, which calls mutate() directly.
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new Error(OFFLINE_MESSAGE);
      }

      const startedAt = Date.now();
      for (const [batchId, pending] of pendingFileReadiness) {
        if (startedAt - pending.startedAt > READINESS_RETENTION_MS) pendingFileReadiness.delete(batchId);
      }
      let createdBatchId: string | undefined;
      try {
        // Read at mutation time to avoid a stale closure.
        const { config, allFiles, targetLake, optionalSteps, pendingDriveFolder, recoverableLake, createSource } =
          useDataLakeWizardStore.getState();
        const result = await runBatchUpload(
          { config, allFiles, targetLake, optionalSteps, pendingDriveFolder, recoverableLake, createSource },
          {
            updateUploadProgress,
            setStep,
            setRecoverableLake,
            onBatchCreated: batchId => {
              createdBatchId = batchId;
              pendingFileReadiness.set(batchId, { startedAt });
              queryClient.invalidateQueries({ queryKey: dataLakeKeys.activeBatches });
            },
            onUploadComplete: () => {
              queryClient.invalidateQueries({ queryKey: dataLakeKeys.list });
              // First lake unlocks the 'datalakes' gear; first file unlocks 'files'.
              // Show their rewards without waiting out the gears/status staleTime.
              invalidateGearsStatusWhileLocked(queryClient, ['datalakes', 'files']);
            },
            refreshUser: () => useUser.getState().refreshUser(),
          }
        );
        if (result.batchId) {
          const pending = pendingFileReadiness.get(result.batchId);
          if (pending) pending.uploadedFiles = result.uploadedCount;
          logFileReadiness(result.batchId, logEvent);
        }
        return result;
      } catch (error: unknown) {
        if (createdBatchId) pendingFileReadiness.delete(createdBatchId);
        throw error;
      }
    },
    onSuccess: result => {
      if (result.failedCount === 0) {
        toast.success(`All ${result.uploadedCount} files uploaded successfully!`);
      } else {
        toast.warning(`${result.uploadedCount} uploaded, ${result.failedCount} failed`);
      }
    },
    onError: (error: unknown) => {
      // Classify into a distinct kind + human message. Critically, a validation (422)
      // failure is translated from the config here - the server's raw zod/validator
      // text must never reach the UI.
      const { config, targetLake } = useDataLakeWizardStore.getState();
      const { kind, message } = classifyUploadError(error, {
        config: { name: config.name, tagPrefix: config.tagPrefix },
        isAppend: !!targetLake,
      });
      updateUploadProgress({ status: 'error', errorKind: kind, errorMessage: message });
      // A lake-cap or plan refusal comes from the create call, before the pipeline leaves Configure.
      // It is final, so move to the Upload step's error state, which shows it with its notice.
      if (kind === 'entitlement') setStep('upload');
      // This can fire before setStep('upload') runs (e.g. the very first request
      // fails while offline), leaving the wizard on the Configure step with no
      // other feedback - so this toast's retry action is the only signal the user
      // gets.
      // Stable id: a retry that fails again (e.g. still offline) replaces this
      // toast instead of stacking a new one on top of it - same id as the
      // pre-flight check in DataLakeWizardModal's handleStartUpload, since both
      // represent the one current upload attempt's error state.
      toast.error(message, {
        id: 'data-lake-batch-upload-error',
        duration: 8000,
        // A retry cannot clear an entitlement refusal, so it gets no button that implies otherwise.
        action: kind === 'entitlement' ? undefined : { label: 'Retry', onClick: () => retryRef.current() },
      });
    },
  });

  useEffect(() => {
    retryRef.current = () => mutation.mutate();
  });
  return mutation;
}

/**
 * Hook: the wizard's FILELESS commit - create the lake, then bind the Drive folder picked during
 * create so ingest runs from Drive alone, with no local upload (#1916).
 *
 * The upload pipeline (useBatchUpload) cannot serve this: it creates the lake as a side effect of a
 * batch and refuses an empty file set. This is the same create call, followed by the connect, with
 * one rule the upload path shares - a commit that cannot be completed leaves nothing the user can
 * see, so a refused connect (Personal-scope lake, non-manager, folder already claimed) rolls the
 * lake it just made back rather than stranding a visible empty one. DELETE /api/data-lakes/:id is
 * a reversible ARCHIVE, so the row survives out of the user's lists - same as the upload path's
 * total-failure rollback, which archives too.
 *
 * Reuses uploadProgress for its status/error state so the Complete and Failed screens, the error
 * classification, and the retry toast are the same ones the upload path uses; UploadStep tells the
 * two apart by `totalFiles === 0` and swaps in Drive wording.
 */
export function useCreateLakeFromDrive() {
  const updateUploadProgress = useDataLakeWizardStore(s => s.updateUploadProgress);
  const setStep = useDataLakeWizardStore(s => s.setStep);
  const setRecoverableLake = useDataLakeWizardStore(s => s.setRecoverableLake);
  const queryClient = useQueryClient();
  // Same indirection as useBatchUpload: lets onError's retry action call the mutation it belongs to.
  const retryRef = useRef<() => void>(() => {});

  const mutation = useMutation({
    mutationFn: async () => {
      // Matches useBatchUpload's guard: fail before the request rather than letting it reject.
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new Error(OFFLINE_MESSAGE);
      }

      // Read at mutation time to avoid a stale closure, as everywhere else in this module.
      const { config, pendingDriveFolder, targetLake, recoverableLake, createSource } =
        useDataLakeWizardStore.getState();
      if (!pendingDriveFolder) throw new Error('No Google Drive folder selected');
      // Append mode never reaches here - it has a lake, so DriveConnectAction connects directly.
      if (targetLake) throw new Error('This data lake already exists - connect Drive from its header instead');

      const tagPrefix = submittedTagPrefix(config.tagPrefix);
      // Same reuse rule as the upload path: this path archives its own lake on a failed connect
      // (below), and an archived lake keeps its prefix claim - so a retry on the same prefix has
      // to restore that lake rather than create a second one the claim would refuse.
      const {
        id: dataLakeId,
        status: lakeStatus,
        slug,
      } = await resolveCreateModeLake(config, tagPrefix, createSource, recoverableLake, setRecoverableLake);

      setStep('upload');
      updateUploadProgress({
        ...zeroProgressCounts(),
        status: 'uploading',
        // Carried onto this path too: the fileless Drive create has its own Complete screen, and a
        // lake born draft serves nothing whether its files arrive by upload or by Drive (#3222).
        lakeStatus,
        lakeId: dataLakeId,
        // Clear any error from a prior attempt so a retry starts clean.
        errorMessage: undefined,
        errorKind: undefined,
        driveRollback: undefined,
      });

      try {
        await connectPendingDriveFolder(dataLakeId, pendingDriveFolder);
      } catch (err) {
        // Archives the lake (the route is a reversible archive, not a hard delete), which is enough
        // to keep it out of every list the user sees. Best-effort: a cleanup failure must not mask
        // the refusal the user needs to read - but its outcome has to reach the Failed screen,
        // which otherwise tells the user the lake is gone while it is still live in their list.
        // Set before rethrowing: updateUploadProgress merges, so onError's status/error fields
        // land on top of this rather than replacing it.
        const driveRollback = await api
          .delete(`/api/data-lakes/${dataLakeId}`)
          .then(() => 'archived' as const)
          .catch(() => 'failed' as const);
        // Only once the archive took: a lake left live in some other state must not be restored
        // by the next retry. Mirrors the upload path's rollback.
        setRecoverableLake(
          driveRollback === 'archived' ? { id: dataLakeId, tagPrefix, slug, organizationId: activeOrgId() } : null
        );
        updateUploadProgress({ driveRollback });
        throw err;
      }

      // The commit landed in this lake, so it is no longer a candidate to restore-and-reuse.
      // Keyed on the id for the same reason as the upload path: a retry that changed the prefix
      // commits into a different lake, and the remembered one is still archived holding the old one.
      if (recoverableLake?.id === dataLakeId) setRecoverableLake(null);
      updateUploadProgress({ status: 'complete' });
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.list });
      // First lake unlocks the 'datalakes' gear; no files yet, so 'files' stays locked.
      invalidateGearsStatusWhileLocked(queryClient, ['datalakes']);

      return { dataLakeId };
    },
    onSuccess: () => {
      const { pendingDriveFolder } = useDataLakeWizardStore.getState();
      toast.success(`Syncing "${pendingDriveFolder?.folderName || 'your Drive folder'}" into the new data lake...`);
    },
    onError: (error: unknown) => {
      const { config, targetLake } = useDataLakeWizardStore.getState();
      const { kind, message } = classifyUploadError(error, {
        config: { name: config.name, tagPrefix: config.tagPrefix },
        isAppend: !!targetLake,
      });
      updateUploadProgress({ status: 'error', errorKind: kind, errorMessage: message });
      // Same reason as the upload path: the create refusal lands before setStep('upload') runs.
      if (kind === 'entitlement') setStep('upload');
      // Same toast id as the upload path: both represent the one current commit attempt's error.
      toast.error(message, {
        id: 'data-lake-batch-upload-error',
        duration: 8000,
        // A retry cannot clear an entitlement refusal, so it gets no button that implies otherwise.
        action: kind === 'entitlement' ? undefined : { label: 'Retry', onClick: () => retryRef.current() },
      });
    },
  });

  useEffect(() => {
    retryRef.current = () => mutation.mutate();
  });
  return mutation;
}

// ── WebSocket Progress Listener ─────────────────────────────────────────────

/**
 * Hook: Subscribe to real-time batch progress updates via WebSocket.
 * Updates chunkedFiles and vectorizedFiles counters as the server processes files.
 * Should be mounted in any component that displays upload progress.
 */
export function useBatchProgressListener() {
  const { subscribeToAction } = useWebsocket();
  // Use targeted selector - subscribing to the full uploadProgress object would
  // cause re-render then unsubscribe/resubscribe on every progress tick
  const batchId = useDataLakeWizardStore(s => s.uploadProgress.currentBatchId);
  const updateUploadProgress = useDataLakeWizardStore(s => s.updateUploadProgress);

  useEffect(() => {
    if (!batchId) return;

    const unsubscribe = subscribeToAction('data_lake_batch_progress', async (message: IMessageDataToClient) => {
      if (message.action !== 'data_lake_batch_progress') return;
      if (message.batchId !== batchId) return;

      const updates: Partial<UploadProgress> = {};

      if (message.chunkedFiles !== undefined) {
        updates.chunkedFiles = message.chunkedFiles;
      }
      if (message.vectorizedFiles !== undefined) {
        updates.vectorizedFiles = message.vectorizedFiles;
      }
      if (message.failedFiles !== undefined) {
        updates.failedFiles = message.failedFiles;
      }
      if (message.processingFailedFiles !== undefined) {
        updates.processingFailedFiles = message.processingFailedFiles;
      }
      if (message.status === 'completed' || message.status === 'completed_with_errors') {
        // Cache invalidation for a completed batch lives in useDataLakeBatchCompletionSync below,
        // not here - this listener unsubscribes as soon as resetWizard (Done) clears currentBatchId,
        // which happens the moment browser uploads finish, before chunk/vectorize ever completes.
        updates.status = 'complete';
      }
      if (message.taxonomyStatus !== undefined) {
        updates.taxonomyStatus = message.taxonomyStatus;
      }

      if (Object.keys(updates).length > 0) {
        updateUploadProgress(updates);
      }
    });

    return unsubscribe;
  }, [batchId, subscribeToAction, updateUploadProgress]);
}

/**
 * Hook: keep the lake list, health-badge, browse-tree tag-count, and article/file caches in sync
 * with ANY batch's completion - independent of the wizard's own currentBatchId, unlike
 * useBatchProgressListener above. Done (resetWizard) clears currentBatchId the moment the user
 * leaves the Complete screen - which itself appears as soon as browser uploads finish, before
 * chunk/vectorize ever does - so a listener keyed on that id unsubscribes before a still-ingesting
 * batch's `completed` message can arrive. This hook reads nothing from the wizard store, so it
 * survives Done/Close and reopening the wizard for a second lake. Mount at the ProviderBundle
 * boundary (not DataLakeUploadIndicator/Notebook layout, and not UploadStep) - ProviderBundle is
 * the one ancestor every route that carries the upload wizard actually renders, including
 * standalone premium routes that render it without NotebookLayout (#3238 review).
 * (#1666, #3234)
 */
export function useDataLakeBatchCompletionSync() {
  const { mutate: logEvent } = useLogEvent();
  const { subscribeToAction } = useWebsocket();
  const queryClient = useQueryClient();

  useEffect(() => {
    const unsubscribe = subscribeToAction('data_lake_batch_progress', async (message: IMessageDataToClient) => {
      if (message.action !== 'data_lake_batch_progress') return;
      const pending = pendingFileReadiness.get(message.batchId);
      if (pending) {
        if (message.status === 'failed' || message.status === 'cancelled') {
          pendingFileReadiness.delete(message.batchId);
        } else if (message.status === 'completed' || message.status === 'completed_with_errors') {
          pending.readyAt ??= Date.now();
          logFileReadiness(message.batchId, logEvent);
        }
      }
      if (message.status !== 'completed' && message.status !== 'completed_with_errors') return;

      // The message carries no lake id, so refresh every mounted health badge; only the active
      // lake-detail view mounts one, so this is a single cheap refetch at most.
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.healthRoot });
      // `fileCount`/`totalSizeBytes` are cached rollups on the lake document. The batch-upload door
      // invalidates `list` at SUBMIT time (see useBatchUpload), which is too early - ingestion
      // hasn't run yet - so this is the first point the server value is actually fresh.
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.list });
      // Browse-tree counts (and an emptied lake's very presence in the tree) are stale until
      // ingestion tags the files - this is that point.
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.tagCountsRoot });
      // The tree's COUNT refreshing is not enough - an already-open category/Uncategorized
      // view queries articles/files independently (useGetDataLakeArticles / dataLakeFiles),
      // and those sit on a 5-minute staleTime with focus refetch off, so a file uploaded into
      // a folder the user already has open stays invisible there until this fires too.
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.articlesRoot });
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.filesRoot });
    });

    return unsubscribe;
  }, [subscribeToAction, queryClient, logEvent]);
}
