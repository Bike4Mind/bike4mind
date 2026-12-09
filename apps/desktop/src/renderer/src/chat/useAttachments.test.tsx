// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AddAttachmentsResult,
  AttachmentUploadProgress,
  AttachmentUploadResult,
  ChatAttachment,
  ChatAttachmentInput,
  ChatImageRef,
} from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAttachmentDraft, type AttachmentDraft } from './useAttachments';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ATTACHMENT: ChatAttachment = {
  id: 'a1',
  kind: 'image',
  name: 'screenshot.png',
  mediaType: 'image/png',
  byteSize: 10,
  sourceBytes: 10,
};

const IMAGE: ChatImageRef = {
  source: 'media',
  url: 'b4m-media://media/s1/00000000-0000-4000-8000-000000000000.png',
  nameHint: 'screenshot',
};

const attachImage = vi.fn<(sessionId: string, image: ChatImageRef) => Promise<AddAttachmentsResult>>();
const addAttachments =
  vi.fn<
    (
      hostId: string,
      sessionId: string,
      inputs: ChatAttachmentInput[],
      batchId: string
    ) => Promise<AttachmentUploadResult>
  >();
const cancelAttachmentUpload = vi.fn<(batchId: string, fileIndex?: number) => Promise<void>>();
let pushProgress: (progress: AttachmentUploadProgress) => void = () => undefined;

vi.mock('../host/hostChat', () => ({
  hostChat: {
    attachStoredImage: (sessionId: string, image: ChatImageRef) => attachImage(sessionId, image),
    discardAttachment: async () => undefined,
  },
}));

let root: Root;
let host: HTMLElement;
let draft: AttachmentDraft;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function HookHost({ sessionId }: { sessionId: string | null }) {
  draft = useAttachmentDraft(sessionId, 'remote-1');
  return null;
}

beforeEach(() => {
  attachImage.mockReset();
  addAttachments.mockReset();
  cancelAttachmentUpload.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('b4m', {
    chat: {
      addAttachments,
      cancelAttachmentUpload,
      onAttachmentUploadProgress: (listener: (progress: AttachmentUploadProgress) => void) => {
        pushProgress = listener;
        return () => {
          pushProgress = () => undefined;
        };
      },
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function mount(sessionId: string | null) {
  await act(async () => root.render(<HookHost sessionId={sessionId} />));
}

describe('useAttachmentDraft.attachImage', () => {
  it('sends the image for the open session and appends what came back', async () => {
    attachImage.mockResolvedValue({ attachments: [ATTACHMENT], rejected: [] });
    await mount('s1');

    await act(async () => draft.attachImage(IMAGE));

    expect(attachImage).toHaveBeenCalledWith('s1', IMAGE);
    expect(draft.attachments).toEqual([ATTACHMENT]);
    expect(draft.rejected).toEqual([]);
    expect(draft.busy).toBe(false);
  });

  // A batch that lost its only file is not an error to throw; the composer shows why.
  it('keeps the rejection and stops being busy when nothing could be attached', async () => {
    attachImage.mockResolvedValue({
      attachments: [],
      rejected: [{ name: 'image', reason: 'That image is no longer available.' }],
    });
    await mount('s1');

    await act(async () => draft.attachImage(IMAGE));

    expect(draft.attachments).toEqual([]);
    expect(draft.rejected).toEqual([{ name: 'image', reason: 'That image is no longer available.' }]);
    expect(draft.busy).toBe(false);
  });

  it('does nothing without a session', async () => {
    await mount(null);

    await act(async () => draft.attachImage(IMAGE));

    expect(attachImage).not.toHaveBeenCalled();
    expect(draft.busy).toBe(false);
  });
});

describe('attachment draft lifetime', () => {
  it('ignores results and rejections from the previous session without clearing the new busy state', async () => {
    const previous = deferred<AddAttachmentsResult>();
    const current = deferred<AddAttachmentsResult>();
    attachImage.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    await mount('s1');
    let previousIntake: Promise<void>;
    act(() => {
      previousIntake = draft.attachImage(IMAGE);
    });
    expect(draft.busy).toBe(true);

    await mount('s2');
    expect(draft.busy).toBe(false);
    let currentIntake: Promise<void>;
    act(() => {
      currentIntake = draft.attachImage(IMAGE);
    });
    await act(async () => {
      previous.resolve({ attachments: [ATTACHMENT], rejected: [{ name: 'old', reason: 'old rejection' }] });
      await previousIntake;
    });
    expect(draft.attachments).toEqual([]);
    expect(draft.rejected).toEqual([]);
    expect(draft.busy).toBe(true);

    await act(async () => {
      current.resolve({ attachments: [ATTACHMENT], rejected: [] });
      await currentIntake;
    });
    expect(draft.attachments).toEqual([ATTACHMENT]);
    expect(draft.busy).toBe(false);
  });

  it('does not restore an abandoned draft after switching away and back', async () => {
    const previous = deferred<AddAttachmentsResult>();
    attachImage.mockReturnValueOnce(previous.promise);
    await mount('s1');
    let intake: Promise<void>;
    act(() => {
      intake = draft.attachImage(IMAGE);
    });
    await mount('s2');
    await mount('s1');

    await act(async () => {
      previous.resolve({ attachments: [ATTACHMENT], rejected: [] });
      await intake;
    });
    expect(draft.attachments).toEqual([]);
    expect(draft.busy).toBe(false);
  });

  it('ignores a captured callback from a session that has been left', async () => {
    attachImage.mockResolvedValue({ attachments: [], rejected: [] });
    await mount('s1');
    const previousAttach = draft.attachImage;
    await mount('s2');
    await mount('s1');

    await act(async () => previousAttach(IMAGE));

    expect(attachImage).not.toHaveBeenCalled();
    expect(draft.busy).toBe(false);
  });

  it('stays busy until every concurrent intake has finished', async () => {
    const first = deferred<AddAttachmentsResult>();
    const second = deferred<AddAttachmentsResult>();
    attachImage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await mount('s1');
    let firstIntake: Promise<void>;
    let secondIntake: Promise<void>;
    act(() => {
      firstIntake = draft.attachImage(IMAGE);
      secondIntake = draft.attachImage(IMAGE);
    });
    const secondAttachment = { ...ATTACHMENT, id: 'a2' };
    await act(async () => {
      second.resolve({ attachments: [secondAttachment], rejected: [] });
      await secondIntake;
    });
    expect(draft.attachments).toEqual([secondAttachment]);
    expect(draft.busy).toBe(true);

    await act(async () => {
      first.resolve({ attachments: [ATTACHMENT], rejected: [] });
      await firstIntake;
    });
    expect(draft.attachments).toEqual([secondAttachment, ATTACHMENT]);
    expect(draft.busy).toBe(false);
  });

  it('invalidates pending results when the draft is cleared', async () => {
    const previous = deferred<AddAttachmentsResult>();
    const current = deferred<AddAttachmentsResult>();
    attachImage.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    await mount('s1');
    let previousIntake: Promise<void>;
    act(() => {
      previousIntake = draft.attachImage(IMAGE);
    });
    act(() => draft.clear());
    expect(draft.busy).toBe(false);
    let currentIntake: Promise<void>;
    act(() => {
      currentIntake = draft.attachImage(IMAGE);
    });

    await act(async () => {
      previous.resolve({ attachments: [ATTACHMENT], rejected: [{ name: 'old', reason: 'old rejection' }] });
      await previousIntake;
    });
    expect(draft.attachments).toEqual([]);
    expect(draft.rejected).toEqual([]);
    expect(draft.busy).toBe(true);

    await act(async () => {
      current.resolve({ attachments: [ATTACHMENT], rejected: [] });
      await currentIntake;
    });
    expect(draft.attachments).toEqual([ATTACHMENT]);
    expect(draft.busy).toBe(false);
  });

  it('shows a failed intake as a rejection and keeps other current requests busy', async () => {
    const first = deferred<AddAttachmentsResult>();
    const second = deferred<AddAttachmentsResult>();
    attachImage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await mount('s1');
    let firstIntake: Promise<void>;
    let secondIntake: Promise<void>;
    act(() => {
      firstIntake = draft.attachImage(IMAGE);
      secondIntake = draft.attachImage(IMAGE);
    });
    await act(async () => {
      first.reject(new Error('read failed'));
      await firstIntake;
    });
    expect(draft.rejected).toEqual([{ name: 'Attachment', reason: 'read failed' }]);
    expect(draft.busy).toBe(true);

    await act(async () => {
      second.resolve({ attachments: [ATTACHMENT], rejected: [] });
      await secondIntake;
    });
    expect(draft.attachments).toEqual([ATTACHMENT]);
    expect(draft.busy).toBe(false);
  });
});

const PASTED: ChatAttachmentInput = {
  source: 'bytes',
  name: 'shot.png',
  mediaType: 'image/png',
  data: new Uint8Array(3),
};

describe('attachment uploads', () => {
  it('sends to the session host with a fresh batch id and shows progress until the batch settles', async () => {
    const batch = deferred<AttachmentUploadResult>();
    addAttachments.mockReturnValueOnce(batch.promise);
    await mount('s1');
    let intake: Promise<void>;
    act(() => {
      intake = draft.add([PASTED]);
    });
    const [hostId, sessionId, inputs, batchId] = addAttachments.mock.calls[0];
    expect([hostId, sessionId, inputs]).toEqual(['remote-1', 's1', [PASTED]]);

    act(() =>
      pushProgress({ batchId, files: [{ name: 'shot.png', totalBytes: 300, sentBytes: 100, state: 'uploading' }] })
    );
    expect(draft.uploads).toEqual([
      { key: `${batchId}:0`, name: 'shot.png', totalBytes: 300, sentBytes: 100, state: 'uploading' },
    ]);

    await act(async () => {
      batch.resolve({ attachments: [ATTACHMENT], rejected: [], failed: [] });
      await intake;
    });
    expect(draft.uploads).toEqual([]);
    expect(draft.attachments).toEqual([ATTACHMENT]);
  });

  it('ignores progress for a batch it did not start', async () => {
    await mount('s1');
    act(() => pushProgress({ batchId: 'other', files: [{ name: 'x', totalBytes: 1, sentBytes: 0, state: 'queued' }] }));
    expect(draft.uploads).toEqual([]);
  });

  // A host that drops mid-upload settles the batch with a failure; no chip may stay behind.
  it('clears the chip and offers a retry when the host drops mid-upload', async () => {
    const batch = deferred<AttachmentUploadResult>();
    addAttachments.mockReturnValueOnce(batch.promise);
    await mount('s1');
    let intake: Promise<void>;
    act(() => {
      intake = draft.add([PASTED]);
    });
    const batchId = addAttachments.mock.calls[0][3];
    act(() =>
      pushProgress({ batchId, files: [{ name: 'shot.png', totalBytes: 300, sentBytes: 100, state: 'uploading' }] })
    );

    const reason = 'The connection to the host was lost before the file was sent.';
    await act(async () => {
      batch.resolve({ attachments: [], rejected: [], failed: [{ name: 'shot.png', reason, input: PASTED }] });
      await intake;
    });
    expect(draft.uploads).toEqual([]);
    expect(draft.busy).toBe(false);
    expect(draft.failed).toEqual([{ key: expect.any(String), name: 'shot.png', reason }]);

    addAttachments.mockResolvedValueOnce({ attachments: [ATTACHMENT], rejected: [], failed: [] });
    await act(async () => draft.retry(draft.failed[0].key));
    expect(addAttachments).toHaveBeenLastCalledWith('remote-1', 's1', [PASTED], expect.any(String));
    expect(addAttachments.mock.calls[1][3]).not.toBe(batchId);
    expect(draft.failed).toEqual([]);
    expect(draft.attachments).toEqual([ATTACHMENT]);
  });

  it('cancels one file of a batch by its index', async () => {
    const batch = deferred<AttachmentUploadResult>();
    addAttachments.mockReturnValueOnce(batch.promise);
    await mount('s1');
    act(() => {
      void draft.add([PASTED, PASTED]);
    });
    const batchId = addAttachments.mock.calls[0][3];
    act(() =>
      pushProgress({
        batchId,
        files: [
          { name: 'shot.png', totalBytes: 3, sentBytes: 3, state: 'done' },
          { name: 'shot.png', totalBytes: 3, sentBytes: 0, state: 'uploading' },
        ],
      })
    );
    expect(draft.uploads.map(upload => upload.key)).toEqual([`${batchId}:1`]);

    act(() => draft.cancel(`${batchId}:1`));
    expect(cancelAttachmentUpload).toHaveBeenCalledWith(batchId, 1);
    expect(draft.uploads).toEqual([]);
  });

  it('cancels what is still uploading when the conversation is left', async () => {
    addAttachments.mockReturnValueOnce(new Promise(() => undefined));
    await mount('s1');
    act(() => {
      void draft.add([PASTED]);
    });
    const batchId = addAttachments.mock.calls[0][3];

    await mount('s2');
    expect(cancelAttachmentUpload).toHaveBeenCalledWith(batchId);
  });
});

describe('useAttachmentDraft.restore', () => {
  it('puts back the attachments a refused send took, once each, only for the open session', async () => {
    await mount('s1');
    await act(async () => draft.restore([ATTACHMENT]));
    await act(async () => draft.restore([ATTACHMENT]));
    expect(draft.attachments).toEqual([ATTACHMENT]);

    const captured = draft.restore;
    await mount('s2');
    await act(async () => captured([ATTACHMENT]));
    expect(draft.attachments).toEqual([]);
  });
});
