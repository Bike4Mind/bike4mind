import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatAttachmentInput } from '@shared/chat';
import type {
  AccountFilesApi,
  AccountFileUploadInput,
  AccountFileUploadProgress,
  AccountFileUploadRefusal,
} from '@shared/accountFiles';
import { MAX_ACCOUNT_FILE_UPLOAD_BYTES, MAX_ACCOUNT_FILE_UPLOADS } from '@shared/accountFiles';

export interface FileUploadRow extends AccountFileUploadProgress {
  /** Kept for Try again. */
  input?: AccountFileUploadInput;
}

export interface FileUploads {
  /** Uploads still running or failed; a finished one leaves and shows up in the list. */
  rows: FileUploadRow[];
  /** Bumped each time an upload finishes, so the list re-reads. */
  landed: number;
  /** A one-off message for the place to show, such as a dropped folder. */
  notice: string | null;
  clearNotice: () => void;
  start: (inputs: readonly ChatAttachmentInput[]) => Promise<void>;
  retry: (uploadId: string) => void;
  dismiss: (uploadId: string) => void;
}

export const FOLDER_NOTICE = "Folders can't be uploaded. Drop the files inside instead.";

export function uploadFailureText(refusal: AccountFileUploadRefusal | undefined): string {
  switch (refusal) {
    case 'unsupported':
      return "This file type isn't supported";
    case 'too-large':
      return 'Larger than your upload limit';
    case 'quota':
      return 'Your Bike4Mind storage is full';
    case 'rate-limited':
      return 'Too many uploads right now';
    case 'blocked':
      return 'Blocked by the safety scan';
    case 'offline':
      return "Couldn't reach Bike4Mind";
    default:
      return "Couldn't upload this file";
  }
}

/** The drop and picker shape (useAttachments' toAttachmentInputs) as an upload request. */
function toUploadInput(input: ChatAttachmentInput): AccountFileUploadInput {
  if (input.source === 'path') return { source: 'path', path: input.path };
  return { source: 'bytes', name: input.name, mediaType: input.mediaType, data: new Uint8Array(input.data) };
}

export function uploadStepText(row: FileUploadRow): string {
  if (row.state === 'queued') return 'Waiting...';
  if (row.state === 'scanning') return 'Checking the file...';
  return 'Uploading...';
}

/**
 * The upload queue's view, held by the shell rather than the Files place so its rows survive
 * leaving the place (main keeps the queue itself, see main/chat/files/FilesService.ts).
 */
export function useFileUploads(api: AccountFilesApi | undefined, accountKey: string, enabled: boolean): FileUploads {
  // Subscribed from the first visit on, so a shell that never opens Files never listens.
  const [armed, setArmed] = useState(enabled);
  if (enabled && !armed) setArmed(true);
  const [rows, setRows] = useState<FileUploadRow[]>([]);
  const [landed, setLanded] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const inputs = useRef(new Map<string, AccountFileUploadInput>());
  const seen = useRef(new Set<string>());
  // Uploads queued under an earlier account: main still reports them until it aborts them.
  const stale = useRef(new Set<string>());
  const generation = useRef(0);

  useEffect(() => {
    if (!api || !armed) return;
    return api.onUploadProgress(progress => {
      if (stale.current.has(progress.uploadId)) {
        if (progress.state === 'done' || progress.state === 'failed') stale.current.delete(progress.uploadId);
        return;
      }
      seen.current.add(progress.uploadId);
      if (progress.state === 'done' || (progress.state === 'failed' && progress.refusal === 'cancelled')) {
        inputs.current.delete(progress.uploadId);
        setRows(current => current.filter(row => row.uploadId !== progress.uploadId));
        if (progress.state === 'done') setLanded(count => count + 1);
        return;
      }
      if (progress.state === 'failed' && progress.refusal === 'folder') {
        inputs.current.delete(progress.uploadId);
        setRows(current => current.filter(row => row.uploadId !== progress.uploadId));
        setNotice(FOLDER_NOTICE);
        return;
      }
      setRows(current => {
        const next = { ...progress, input: inputs.current.get(progress.uploadId) };
        return current.some(row => row.uploadId === progress.uploadId)
          ? current.map(row => (row.uploadId === progress.uploadId ? next : row))
          : [...current, next];
      });
    });
  }, [api, armed]);

  useEffect(() => {
    generation.current++;
    for (const uploadId of seen.current) stale.current.add(uploadId);
    seen.current.clear();
    inputs.current.clear();
    setRows([]);
    setNotice(null);
  }, [accountKey]);

  const startBatch = useCallback(
    async (queued: AccountFileUploadInput[]) => {
      if (!api) return;
      const startedIn = generation.current;
      let result: Awaited<ReturnType<AccountFilesApi['upload']>>;
      try {
        result = await api.upload(queued);
      } catch {
        result = { ok: false, reason: 'failed' };
      }
      if (startedIn !== generation.current) {
        if (!result.ok) return;
        const late = new Set(result.uploads.map(upload => upload.uploadId));
        for (const uploadId of late) {
          stale.current.add(uploadId);
          // Main may have queued them under the new account; files picked for the old one never go there.
          void api.cancelUpload(uploadId).catch(() => {});
        }
        setRows(current => current.filter(row => !late.has(row.uploadId)));
        return;
      }
      if (!result.ok) {
        setNotice(uploadFailureText(result.reason === 'offline' ? 'offline' : 'failed'));
        return;
      }
      const { uploads } = result;
      uploads.forEach(({ uploadId }, index) => {
        seen.current.add(uploadId);
        if (queued[index]) inputs.current.set(uploadId, queued[index]);
      });
      setRows(current => {
        const known = new Set(current.map(row => row.uploadId));
        const merged = current.map(row => ({ ...row, input: row.input ?? inputs.current.get(row.uploadId) }));
        const added = uploads
          .filter(upload => !known.has(upload.uploadId))
          .map((upload): FileUploadRow => ({
            uploadId: upload.uploadId,
            name: upload.name,
            state: 'queued',
            input: inputs.current.get(upload.uploadId),
          }));
        return [...merged, ...added];
      });
    },
    [api]
  );

  const startQueued = useCallback(
    async (queued: AccountFileUploadInput[]) => {
      if (!api) return;
      const fitting = queued.filter(
        input => input.source === 'path' || input.data.byteLength <= MAX_ACCOUNT_FILE_UPLOAD_BYTES
      );
      if (fitting.length < queued.length) setNotice(uploadFailureText('too-large'));
      const startedIn = generation.current;
      for (let start = 0; start < fitting.length; start += MAX_ACCOUNT_FILE_UPLOADS) {
        if (startedIn !== generation.current) return;
        await startBatch(fitting.slice(start, start + MAX_ACCOUNT_FILE_UPLOADS));
      }
    },
    [api, startBatch]
  );

  const start = useCallback(
    (attachments: readonly ChatAttachmentInput[]) => startQueued(attachments.map(toUploadInput)),
    [startQueued]
  );

  const dismiss = useCallback((uploadId: string) => {
    inputs.current.delete(uploadId);
    setRows(current => current.filter(row => row.uploadId !== uploadId));
  }, []);

  const retry = useCallback(
    (uploadId: string) => {
      const input = inputs.current.get(uploadId);
      dismiss(uploadId);
      if (input) void startQueued([input]);
    },
    [dismiss, startQueued]
  );

  const clearNotice = useCallback(() => setNotice(null), []);

  return { rows, landed, notice, clearNotice, start, retry, dismiss };
}
