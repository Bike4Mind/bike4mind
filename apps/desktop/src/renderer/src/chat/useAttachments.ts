import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AddAttachmentsResult,
  AttachmentUploadFile,
  AttachmentUploadResult,
  ChatAttachment,
  ChatAttachmentInput,
  ChatImageRef,
  FailedAttachmentUpload,
} from '@shared/chat';
import { hostChat } from '../host/hostChat';
import { ipcErrorDetail } from './ipcErrorDetail';

/** One file on its way to the host, as the composer chip shows it. */
export type PendingUpload = AttachmentUploadFile & { key: string };

/** A file that did not reach the host for a reason worth trying again (a dropped connection, say). */
export type FailedUpload = Omit<FailedAttachmentUpload, 'input'> & { key: string };

export interface AttachmentDraft {
  /** Attached to the next turn, in the order they were added. */
  attachments: ChatAttachment[];
  /** Set while files are being read and stored; the composer disables Send meanwhile. */
  busy: boolean;
  /** Files still uploading, with how far each has got. */
  uploads: PendingUpload[];
  /** Files that failed on the way, each with its reason; see retry. */
  failed: FailedUpload[];
  /** Why the last batch lost something. Cleared by the next batch or by dismissing it. */
  rejected: { name: string; reason: string }[];
  dismissRejected: () => void;
  /** The paste and drop paths, which hand over bytes or paths they already have. */
  add: (inputs: ChatAttachmentInput[]) => Promise<void>;
  /** The picker path; opens an OS dialog in main. */
  pick: () => Promise<void>;
  /** Stops one file still uploading; it leaves the draft without a trace. */
  cancel: (uploadKey: string) => void;
  /** Sends a failed file again, as it was first given. */
  retry: (failedKey: string) => Promise<void>;
  dismissFailed: (failedKey: string) => void;
  /** An image already in the thread, read back by the session's host from its own store. */
  attachImage: (image: ChatImageRef) => Promise<void>;
  /** A file a reply named, read by the host only after it checks the path against the session's folders. */
  attachFilePath: (path: string) => Promise<void>;
  remove: (attachmentId: string) => void;
  /** Called once the turn is sent - the attachments now belong to the message, not the draft. */
  clear: () => void;
  /** Put back attachments a refused send took, whose files are still on this session's host. */
  restore: (attachments: readonly ChatAttachment[]) => void;
}

const GONE_IMAGE = 'That image is no longer available.';

type Scope = {
  sessionId: string | null;
  hostId: string;
  requests: Set<symbol>;
  /** Batches this draft started and has not seen settle; cancelled when the scope is left. */
  batches: Set<string>;
};

const uploadKey = (batchId: string, fileIndex: number) => `${batchId}:${fileIndex}`;

/**
 * Attachments waiting to be sent with the next turn, on the host the session lives on.
 *
 * The BYTES are on that host by the time anything lands in `attachments`: main uploads every
 * file (see AttachmentUploader) and this hook only sees descriptors, the upload's progress, and
 * the outcome. That is what makes a removal cheap and a reload survivable, and it is why `remove`
 * also tells the host to throw the file away rather than only dropping it from this array.
 */
export function useAttachmentDraft(sessionId: string | null, hostId: string): AttachmentDraft {
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [failed, setFailed] = useState<(FailedUpload & { input: ChatAttachmentInput })[]>([]);
  const [rejected, setRejected] = useState<{ name: string; reason: string }[]>([]);

  const scope = useMemo<Scope>(
    () => ({ sessionId, hostId, requests: new Set(), batches: new Set() }),
    [sessionId, hostId]
  );
  const activeScope = useRef<Scope | null>(null);

  // A draft belongs to the conversation it was composed in; switching away abandons it rather
  // than carrying a screenshot into an unrelated thread, and stops what it was still sending.
  useLayoutEffect(() => {
    activeScope.current = scope;
    setAttachments([]);
    setUploads([]);
    setFailed([]);
    setRejected([]);
    setBusy(false);
    return () => {
      activeScope.current = null;
      for (const batchId of scope.batches) void window.b4m.chat.cancelAttachmentUpload(batchId);
      scope.batches.clear();
    };
  }, [scope]);

  useEffect(
    () =>
      window.b4m.chat.onAttachmentUploadProgress(progress => {
        if (activeScope.current !== scope || !scope.batches.has(progress.batchId)) return;
        setUploads(current => [
          ...current.filter(upload => !upload.key.startsWith(`${progress.batchId}:`)),
          ...progress.files.flatMap((file, index) =>
            file.state === 'done' ? [] : [{ ...file, key: uploadKey(progress.batchId, index) }]
          ),
        ]);
      }),
    [scope]
  );

  const intake = useCallback(
    async (request: () => Promise<AddAttachmentsResult | AttachmentUploadResult>, batchId?: string) => {
      // A captured paste/drop callback may run after its session has been left.
      if (activeScope.current !== scope) return;
      const requestId = Symbol();
      scope.requests.add(requestId);
      if (batchId) scope.batches.add(batchId);
      const isCurrent = () => activeScope.current === scope && scope.requests.has(requestId);
      setBusy(true);
      setRejected([]);
      try {
        const result = await request();
        if (!isCurrent()) return;
        if (result.attachments.length > 0) setAttachments(current => [...current, ...result.attachments]);
        if (result.rejected.length > 0) setRejected(result.rejected);
        if ('failed' in result && result.failed.length > 0) {
          const failures = result.failed.map((failure, index) => ({
            ...failure,
            key: `${batchId ?? 'request'}:failed:${index}`,
          }));
          setFailed(current => [...current, ...failures]);
        }
      } catch (error) {
        if (!isCurrent()) return;
        setRejected([{ name: 'Attachment', reason: ipcErrorDetail(error) }]);
      } finally {
        if (batchId) {
          scope.batches.delete(batchId);
          // No chip outlives its batch, whatever ended it: a lost connection included.
          setUploads(current => current.filter(upload => !upload.key.startsWith(`${batchId}:`)));
        }
        if (isCurrent()) {
          scope.requests.delete(requestId);
          setBusy(scope.requests.size > 0);
        }
      }
    },
    [scope]
  );

  const add = useCallback(
    async (inputs: ChatAttachmentInput[]) => {
      if (!sessionId || inputs.length === 0) return;
      const batchId = crypto.randomUUID();
      await intake(() => window.b4m.chat.addAttachments(hostId, sessionId, inputs, batchId), batchId);
    },
    [sessionId, hostId, intake]
  );

  const pick = useCallback(async () => {
    if (!sessionId) return;
    const batchId = crypto.randomUUID();
    await intake(() => window.b4m.chat.pickAttachments(hostId, sessionId, batchId), batchId);
  }, [sessionId, hostId, intake]);

  const cancel = useCallback((key: string) => {
    const at = key.lastIndexOf(':');
    void window.b4m.chat.cancelAttachmentUpload(key.slice(0, at), Number(key.slice(at + 1)));
    setUploads(current => current.filter(upload => upload.key !== key));
  }, []);

  const failedRef = useRef(failed);
  failedRef.current = failed;

  const retry = useCallback(
    async (key: string) => {
      const failure = failedRef.current.find(entry => entry.key === key);
      if (!failure) return;
      setFailed(current => current.filter(entry => entry.key !== key));
      await add([failure.input]);
    },
    [add]
  );

  const dismissFailed = useCallback(
    (key: string) => setFailed(current => current.filter(entry => entry.key !== key)),
    []
  );

  const attachImage = useCallback(
    async (image: ChatImageRef) => {
      if (!sessionId) return;
      await intake(async () =>
        image.source === 'remote'
          ? { attachments: [], rejected: [{ name: 'image', reason: GONE_IMAGE }] }
          : hostChat.attachStoredImage(sessionId, image)
      );
    },
    [sessionId, intake]
  );

  const attachFilePath = useCallback(
    async (path: string) => {
      if (!sessionId) return;
      await intake(() => hostChat.attachFilePath(sessionId, path));
    },
    [sessionId, intake]
  );

  const remove = useCallback(
    (attachmentId: string) => {
      setAttachments(current => current.filter(attachment => attachment.id !== attachmentId));
      if (sessionId) {
        hostChat
          .discardAttachment(sessionId, attachmentId)
          .catch(error => console.warn('Could not discard the attachment', error));
      }
    },
    [sessionId]
  );

  const clear = useCallback(() => {
    if (activeScope.current !== scope) return;
    scope.requests.clear();
    setAttachments([]);
    setFailed([]);
    setRejected([]);
    setBusy(false);
  }, [scope]);

  const restore = useCallback(
    (restored: readonly ChatAttachment[]) => {
      if (activeScope.current !== scope || restored.length === 0) return;
      setAttachments(current => [
        ...current,
        ...restored.filter(attachment => !current.some(existing => existing.id === attachment.id)),
      ]);
    },
    [scope]
  );

  const dismissRejected = useCallback(() => setRejected([]), []);

  const visibleFailed = useMemo(() => failed.map(({ key, name, reason }) => ({ key, name, reason })), [failed]);

  return {
    attachments,
    busy,
    uploads,
    failed: visibleFailed,
    rejected,
    dismissRejected,
    add,
    pick,
    cancel,
    retry,
    dismissFailed,
    attachImage,
    attachFilePath,
    remove,
    clear,
    restore,
  };
}

/**
 * Turn whatever a drop or a paste produced into something main can upload.
 *
 * A dropped file has a real path, which is the cheap route: main reads it directly and a 50MB
 * log never crosses IPC. A pasted screenshot exists only in the clipboard and has no path, so
 * its bytes do. `pathFor` returning '' is the signal to take the second route.
 */
export async function toAttachmentInputs(files: readonly File[]): Promise<ChatAttachmentInput[]> {
  const inputs = await Promise.all(
    files.map(async (file): Promise<ChatAttachmentInput> => {
      const path = window.b4m.files.pathFor(file);
      if (path) return { source: 'path', path };
      return {
        source: 'bytes',
        name: file.name || 'pasted-image.png',
        mediaType: file.type || undefined,
        data: new Uint8Array(await file.arrayBuffer()),
      };
    })
  );
  return inputs;
}
