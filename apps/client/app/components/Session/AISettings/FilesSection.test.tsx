import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IFabFileDocument } from '@bike4mind/common';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';

const mockAdd = vi.fn().mockResolvedValue(undefined);
const mockRemove = vi.fn().mockResolvedValue(undefined);
const mockIsPending = vi.fn().mockReturnValue(false);
const mockChunkMutate = vi.fn();
const mockReprocessMutate = vi.fn();
const { mockToastSuccess, mockToastError } = vi.hoisted(() => ({
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
}));
const mockSetWorkBenchFiles = vi.fn();
const { mockSetQueriesData, mockInvalidateQueries } = vi.hoisted(() => ({
  mockSetQueriesData: vi.fn(),
  mockInvalidateQueries: vi.fn(),
}));
const { mockSubscribeToAction, mockGetFabFileByIdFromServer } = vi.hoisted(() => ({
  mockSubscribeToAction: vi.fn(() => vi.fn()),
  mockGetFabFileByIdFromServer: vi.fn(),
}));

let messageFiles: IFabFileDocument[] = [];
let workBenchFiles: IFabFileDocument[] = [];
let systemFiles: IFabFileDocument[] = [];
let currentUserId = 'me';
let sessionUserId = 'me';
// Keyed so a test can set only the setting it cares about; other keys stay undefined,
// matching the real useGetSettingsValue's per-key resolution.
let settingsValues: Record<string, unknown> = {};
// The SERVER-resolved embedding model, which is what the mismatch badge compares against - not the
// `defaultEmbeddingModel` setting. The two differ on any stage that fell back to the keyless
// embedder, and comparing against the setting there flags every healthy file (see the hook).
let effectiveEmbeddingModel: string | undefined;

vi.mock('@client/app/hooks/useNotebookContextFiles', () => ({
  useNotebookContextFiles: () => ({
    addToNotebookContext: mockAdd,
    removeFromNotebookContext: mockRemove,
    isPending: (id: string) => mockIsPending(id),
  }),
}));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: 's1', currentSession: { id: 's1', userId: sessionUserId } }),
  useSystemPromptFiles: () => ({ systemFiles, globalSystemFileIds: [], userSystemFileIds: [] }),
  useWorkBenchActions: () => ({ setWorkBenchFiles: mockSetWorkBenchFiles }),
  useWorkBenchFiles: () => workBenchFiles,
}));

vi.mock('sonner', () => ({ toast: { success: mockToastSuccess, error: mockToastError } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: currentUserId } }) }));
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: mockSubscribeToAction }),
}));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  getFabFileByIdFromServer: (...args: unknown[]) => mockGetFabFileByIdFromServer(...args),
}));
vi.mock('@client/app/hooks/useMessageFiles', () => ({ useMessageFiles: () => messageFiles }));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: undefined }) }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) => settingsValues[key],
  useEffectiveEmbeddingModel: () => effectiveEmbeddingModel,
}));
// useChunkFile stays mocked even though FilesSection no longer calls it, so a regression that
// routes reprocess back through the non-resetting /api/files/chunk door fails on the assertion
// below rather than on a missing-export error.
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useChunkFile: () => ({ mutate: mockChunkMutate }),
  useReprocessFile: () => ({ mutate: mockReprocessMutate }),
}));
const mockRetryMutate = vi.fn();
vi.mock('@client/app/hooks/data/useRetryVectorize', async () => {
  const { getVectorRepairState } = await import('@client/app/utils/vectorRepairState');
  return {
    useCurrentRepairState: getVectorRepairState,
    useRetryVectorize: () => ({ mutate: mockRetryMutate, isPending: false }),
  };
});
vi.mock('@client/app/hooks/useEmbeddingMismatchStatus', () => ({
  useEmbeddingMismatchStatus: () => ({ hasEmbeddingMismatch: () => false }),
}));
vi.mock('@client/app/components/Knowledge/KnowledgeViewer', () => ({ setKnowledgeViewer: vi.fn() }));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries, setQueriesData: mockSetQueriesData }),
}));
vi.mock('@client/app/hooks/useSessionLayout', () => ({
  default: (sel: (s: unknown) => unknown) => sel({ pendingMessageFiles: [], recentArtifacts: [] }),
  setSessionLayout: vi.fn(),
}));

import FilesSection from './FilesSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderPanel = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <FilesSection model="gpt" />
    </CssVarsProvider>
  );

const fab = (id: string, name: string, userId = 'me', mimeType = 'application/pdf'): IFabFileDocument =>
  ({ id, fileName: name, userId, mimeType }) as IFabFileDocument;

// The subscriber effect passes its callback as subscribeToAction's second argument; grab
// the most recent registration so a test can drive it like a real incoming ws message.
const getSubscribedHandler = () =>
  mockSubscribeToAction.mock.calls[mockSubscribeToAction.mock.calls.length - 1][1] as (
    msg: Record<string, unknown>
  ) => Promise<void>;

describe('FilesSection message-scoped files', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mockIsPending.mockReturnValue(false);
    messageFiles = [];
    workBenchFiles = [];
    systemFiles = [];
    currentUserId = 'me';
    sessionUserId = 'me';
    settingsValues = {};
    effectiveEmbeddingModel = undefined;
    mockGetFabFileByIdFromServer.mockReset();
  });

  const shortFile = (id: string) =>
    ({ ...fab(id, 'notes.pdf'), chunkCount: 4, error: 'boom', vectorizeRepairAttempts: 3 }) as IFabFileDocument;

  it('offers Retry on a message file that gave up', () => {
    messageFiles = [shortFile('m1')];
    renderPanel();

    fireEvent.click(screen.getByTestId('files-section-retry-btn-message-m1'));

    expect(mockRetryMutate).toHaveBeenCalledWith('m1');
  });

  it('refreshes the message-file status on failure without a toast', async () => {
    messageFiles = [shortFile('m1')];
    renderPanel();

    await getSubscribedHandler()({
      action: 'update_file_chunk_vector_status',
      fabFileId: 'm1',
      vectorizeStatus: 'failed',
    });

    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: fabFileKeys.doc('m1'), exact: true });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: fabFileKeys.ownBySession('s1'), exact: true });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('renders when the notebook has ONLY message-scoped files', () => {
    // The gating bug this locks: the panel used to early-return on
    // workBenchFiles + systemFiles alone, so a notebook whose only files are
    // message-scoped rendered nothing - hiding the promote action in exactly the
    // case it exists for. Counting messageFiles is what makes it reachable.
    messageFiles = [fab('m1', 'roster.pdf')];

    renderPanel();

    expect(screen.getByTestId('files-section-message-files-group')).toBeTruthy();
    expect(screen.getByTestId('files-section-promote-btn-m1')).toBeTruthy();
  });

  it('labels a message-scoped file as one-message', () => {
    messageFiles = [fab('m1', 'roster.pdf')];
    renderPanel();
    expect(screen.getByTestId('files-section-message-scope-chip-m1').textContent).toMatch(/one message/i);
  });

  it('tags a system prompt file, and an extensionless text file as plain text', () => {
    systemFiles = [fab('sys1', 'policy.pdf')];
    workBenchFiles = [fab('w1', 'notes', 'me', 'text/plain'), fab('w2', 'roster.pdf')];
    renderPanel();

    expect(screen.getByTestId('files-section-system-chip-sys1').textContent).toBe('System prompt');
    expect(screen.getByTestId('files-section-plain-text-chip-w1').textContent).toBe('Plain text');
    expect(screen.queryByTestId('files-section-plain-text-chip-w2')).toBeNull();
  });

  it('promotes through the shared writer, leaving project propagation at its default', () => {
    messageFiles = [fab('m1', 'roster.pdf')];
    renderPanel();

    fireEvent.click(screen.getByTestId('files-section-promote-btn-m1'));

    expect(mockAdd).toHaveBeenCalledOnce();
    expect(mockAdd.mock.calls[0][0]).toBe('s1');
    expect(mockAdd.mock.calls[0][1]).toMatchObject({ id: 'm1' });
    // An explicit gesture, unlike an automatic upload promotion.
    expect(mockAdd.mock.calls[0][2]).toBeUndefined();
  });

  it('disables the promote button while its write is in flight', () => {
    messageFiles = [fab('m1', 'roster.pdf')];
    mockIsPending.mockImplementation((id: string) => id === 'm1');
    renderPanel();

    const btn = screen.getByTestId('files-section-promote-btn-m1') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('hides promote on someone else notebook for a file the user does not own', () => {
    messageFiles = [fab('m1', 'roster.pdf', 'someone-else')];
    sessionUserId = 'someone-else';
    renderPanel();

    expect(screen.queryByTestId('files-section-promote-btn-m1')).toBeNull();
  });

  it("hides promote for a listing-only file even on the viewer's own notebook", () => {
    messageFiles = [{ ...fab('m1', 'roster.pdf', 'someone-else'), listingOnly: true } as IFabFileDocument];
    renderPanel();

    expect(screen.queryByTestId('files-section-promote-btn-m1')).toBeNull();
  });

  it('lets the shared writer reject an unscanned image without reporting success', async () => {
    messageFiles = [{ ...fab('m1', 'shot.png', 'me', 'image/png'), moderationStatus: 'pending' } as IFabFileDocument];
    mockAdd.mockResolvedValueOnce(false);
    renderPanel();

    await act(async () => {
      fireEvent.click(screen.getByTestId('files-section-promote-btn-m1'));
    });

    expect(mockAdd).toHaveBeenCalledWith('s1', messageFiles[0]);
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it('reports success when the shared writer accepts the file', async () => {
    messageFiles = [{ ...fab('m1', 'shot.png', 'me', 'image/png'), moderationStatus: 'clean' } as IFabFileDocument];
    mockAdd.mockResolvedValueOnce(true);
    renderPanel();

    await act(async () => {
      fireEvent.click(screen.getByTestId('files-section-promote-btn-m1'));
    });

    expect(mockToastSuccess).toHaveBeenCalledOnce();
  });

  it('promotes an image once it has cleared moderation', () => {
    messageFiles = [{ ...fab('m1', 'shot.png', 'me', 'image/png'), moderationStatus: 'clean' } as IFabFileDocument];
    renderPanel();

    fireEvent.click(screen.getByTestId('files-section-promote-btn-m1'));

    expect(mockAdd).toHaveBeenCalledOnce();
  });

  it('renders nothing when there are no files of any kind', () => {
    const { container } = renderPanel();
    expect(container.firstChild).toBeNull();
  });

  it('reprocesses a mismatched file through the state-resetting door, not the plain chunk call', () => {
    // /api/files/chunk leaves chunked: true in place, so the queue handler's duplicate-delivery
    // guard drops the message and the file is never re-embedded. Only /api/files/reprocess resets
    // the flags first. No chunkSize goes with it: the rebuild inherits the owner-altitude
    // DefaultChunkSize policy resolved server-side (this test previously asserted a clamped
    // client-side chunkSize, which the reprocess door does not and should not accept).
    settingsValues.DefaultChunkSize = 5000;
    effectiveEmbeddingModel = 'model-b';
    workBenchFiles = [{ ...fab('w1', 'roster.pdf'), embeddingModel: 'model-a' } as IFabFileDocument];

    renderPanel();
    fireEvent.click(screen.getByTestId('files-section-reprocess-btn-workbench-w1'));

    expect(mockChunkMutate).not.toHaveBeenCalled();
    expect(mockReprocessMutate).toHaveBeenCalledOnce();
    expect(mockReprocessMutate.mock.calls[0][0]).toBe('w1');
  });

  it('reports the rebuild as started and does not mark the file complete off the queue ack', () => {
    effectiveEmbeddingModel = 'model-b';
    workBenchFiles = [
      { ...fab('w1', 'roster.pdf'), embeddingModel: 'model-a', chunked: true, vectorized: true } as IFabFileDocument,
    ];

    renderPanel();
    fireEvent.click(screen.getByTestId('files-section-reprocess-btn-workbench-w1'));
    mockReprocessMutate.mock.calls[0][1].onSuccess();

    expect(mockToastSuccess).toHaveBeenCalledOnce();
    expect(mockToastSuccess.mock.calls[0][0]).toMatch(/Re-processing/);
    expect(mockToastSuccess.mock.calls[0][0]).not.toMatch(/Successfully reprocessed/);

    // The optimistic write must not claim the rebuild finished under the current model, and must
    // land in the current session's bucket - a wrong key would write pending state nowhere visible.
    expect(mockSetWorkBenchFiles).toHaveBeenCalledOnce();
    expect(mockSetWorkBenchFiles.mock.calls[0][0]).toBe('s1');
    const updated = mockSetWorkBenchFiles.mock.calls[0][1](workBenchFiles);
    expect(updated[0]).toMatchObject({ chunked: false, vectorized: false });
    expect(updated[0].embeddingModel).toBe('model-a');
    // Feeds the row's disabled predicate, so the button cannot re-arm mid-rebuild and buy a
    // second real reset + re-embed on a stray click.
    expect(updated[0].isChunking).toBe(true);
  });

  it('marks a system-scoped file pending in the system-prompt-files cache', () => {
    effectiveEmbeddingModel = 'model-b';
    systemFiles = [
      { ...fab('sys1', 'policy.pdf'), embeddingModel: 'model-a', chunked: true, vectorized: true } as IFabFileDocument,
    ];

    vi.useFakeTimers();
    renderPanel();
    fireEvent.click(screen.getByTestId('files-section-reprocess-btn-system-sys1'));
    mockReprocessMutate.mock.calls[0][1].onSuccess();

    // System files go through the react-query cache, not the workbench store.
    expect(mockSetWorkBenchFiles).not.toHaveBeenCalled();
    expect(mockSetQueriesData).toHaveBeenCalledOnce();
    expect(mockSetQueriesData.mock.calls[0][0]).toMatchObject({ queryKey: ['system-prompt-files'] });
    const updated = mockSetQueriesData.mock.calls[0][1](systemFiles);
    expect(updated[0]).toMatchObject({ chunked: false, vectorized: false, isChunking: true });
    expect(updated[0].embeddingModel).toBe('model-a');

    // No deferred refetch: ['system-prompt-files', ids] is active while the panel is open, so an
    // invalidation would replace the pending row with server state (resetChunkStateByIds writes
    // isChunking:false) and re-arm the button mid-rebuild.
    vi.advanceTimersByTime(5000);
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
  });

  it('names the remove button after its file, keeping &, / and quotes literal', () => {
    // An icon-only button needs an accessible name; the name is built from the file's own text.
    const name = 'A/B & "C".txt';
    workBenchFiles = [fab('w1', name)];

    renderPanel();

    const btn = screen.getByRole('button', { name: `Remove ${name} from this chat` });
    expect(btn.getAttribute('data-testid')).toBe('files-section-remove-btn-w1');
    fireEvent.click(btn);
    expect(mockRemove).toHaveBeenCalledWith(expect.anything(), 'w1');
  });

  it('names the remove button with the full file name, not the truncated row label', () => {
    const name = 'quarterly-board-review-notes-final-v2.pdf';
    workBenchFiles = [fab('w2', name)];

    renderPanel();

    expect(screen.getByRole('button', { name: `Remove ${name} from this chat` })).toBeTruthy();
  });

  it('renders distinct reprocess testids when the same file id appears in both lists', () => {
    // Locks the fix: handleReprocessFile treats a file as possibly present in both the
    // system and workbench lists, so an unsuffixed testid would collide and getByTestId
    // would throw on more than one match.
    effectiveEmbeddingModel = 'model-b';
    systemFiles = [{ ...fab('dup1', 'shared.pdf'), embeddingModel: 'model-a' } as IFabFileDocument];
    workBenchFiles = [{ ...fab('dup1', 'shared.pdf'), embeddingModel: 'model-a' } as IFabFileDocument];

    renderPanel();

    expect(screen.getByTestId('files-section-reprocess-btn-system-dup1')).toBeTruthy();
    expect(screen.getByTestId('files-section-reprocess-btn-workbench-dup1')).toBeTruthy();
  });

  it('shows the spinner, not the dead error icon, while a rebuild is still chunking', () => {
    // reprocessingFiles[file.id] flips false on the queue ack, long before the rebuild is
    // actually done - file.isChunking is what stays true for the rest of it.
    effectiveEmbeddingModel = 'model-b';
    workBenchFiles = [{ ...fab('w1', 'roster.pdf'), embeddingModel: 'model-a', isChunking: true } as IFabFileDocument];

    renderPanel();

    expect(screen.getByTestId('files-section-reprocess-btn-workbench-w1').querySelector('svg')).toBeTruthy();
    // MUI's CircularProgress renders as role="progressbar"; the dead ErrorIcon does not.
    expect(
      screen.getByTestId('files-section-reprocess-btn-workbench-w1').querySelector('[role="progressbar"]')
    ).toBeTruthy();
  });

  it('reconciles a workbench file from a fresh fetch once vectorizeStatus reports complete', async () => {
    // The ws message carries no embeddingModel (UpdateFabFileChunkVectorStatusAction), so
    // clearing the mismatch badge needs the real fetched doc, not a field copy off msg.
    effectiveEmbeddingModel = 'model-b';
    workBenchFiles = [{ ...fab('w1', 'roster.pdf'), embeddingModel: 'model-a', isChunking: true } as IFabFileDocument];
    const freshFile = { ...fab('w1', 'roster.pdf'), embeddingModel: 'model-b', vectorized: true, chunked: true };
    mockGetFabFileByIdFromServer.mockResolvedValue(freshFile);

    renderPanel();
    const handler = getSubscribedHandler();
    await act(async () => {
      await handler({ action: 'update_file_chunk_vector_status', fabFileId: 'w1', vectorizeStatus: 'complete' });
    });

    expect(mockGetFabFileByIdFromServer).toHaveBeenCalledWith('w1');
    expect(mockSetWorkBenchFiles).toHaveBeenCalledOnce();
    expect(mockSetWorkBenchFiles.mock.calls[0][0]).toBe('s1');
    const updated = mockSetWorkBenchFiles.mock.calls[0][1](workBenchFiles);
    expect(updated[0]).toEqual(freshFile);
  });

  it('reconciles a system file in the system-prompt-files cache once vectorizeStatus reports complete', async () => {
    effectiveEmbeddingModel = 'model-b';
    systemFiles = [{ ...fab('sys1', 'policy.pdf'), embeddingModel: 'model-a', isChunking: true } as IFabFileDocument];
    const freshFile = { ...fab('sys1', 'policy.pdf'), embeddingModel: 'model-b', vectorized: true, chunked: true };
    mockGetFabFileByIdFromServer.mockResolvedValue(freshFile);

    renderPanel();
    const handler = getSubscribedHandler();
    await act(async () => {
      await handler({ action: 'update_file_chunk_vector_status', fabFileId: 'sys1', vectorizeStatus: 'complete' });
    });

    expect(mockSetWorkBenchFiles).not.toHaveBeenCalled();
    expect(mockSetQueriesData).toHaveBeenCalledOnce();
    expect(mockSetQueriesData.mock.calls[0][0]).toMatchObject({ queryKey: ['system-prompt-files'] });
    const updated = mockSetQueriesData.mock.calls[0][1](systemFiles);
    expect(updated[0]).toEqual(freshFile);
  });

  it('clears the pending flags and toasts on a failed rebuild instead of leaving the row stuck', async () => {
    effectiveEmbeddingModel = 'model-b';
    workBenchFiles = [{ ...fab('w1', 'roster.pdf'), embeddingModel: 'model-a', isChunking: true } as IFabFileDocument];

    renderPanel();
    const handler = getSubscribedHandler();
    await act(async () => {
      await handler({
        action: 'update_file_chunk_vector_status',
        fabFileId: 'w1',
        vectorizeStatus: 'failed',
        failedMessage: 'embedding service unavailable',
      });
    });

    expect(mockGetFabFileByIdFromServer).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('embedding service unavailable');
    expect(mockSetWorkBenchFiles).toHaveBeenCalledOnce();
    const updated = mockSetWorkBenchFiles.mock.calls[0][1](workBenchFiles);
    expect(updated[0]).toMatchObject({ isChunking: false, isVectorizing: false });
  });

  it('ignores an update_file_chunk_vector_status message for a file this panel does not render', async () => {
    effectiveEmbeddingModel = 'model-b';
    workBenchFiles = [{ ...fab('w1', 'roster.pdf'), embeddingModel: 'model-a' } as IFabFileDocument];

    renderPanel();
    const handler = getSubscribedHandler();
    await act(async () => {
      await handler({ action: 'update_file_chunk_vector_status', fabFileId: 'unrelated', vectorizeStatus: 'complete' });
    });

    expect(mockGetFabFileByIdFromServer).not.toHaveBeenCalled();
    expect(mockSetWorkBenchFiles).not.toHaveBeenCalled();
    expect(mockSetQueriesData).not.toHaveBeenCalled();
  });

  it('reconciles BOTH stores on completion for a file in the system and workbench lists', async () => {
    // Membership, not either/or: handleReprocessFile marks both rows pending for a dual-membership
    // file, so the reconcile subscriber must clear both too, or the store it skips stays stuck.
    effectiveEmbeddingModel = 'model-b';
    const dual = { ...fab('dup1', 'shared.pdf'), embeddingModel: 'model-a', isChunking: true } as IFabFileDocument;
    systemFiles = [dual];
    workBenchFiles = [dual];
    const freshFile = { ...dual, embeddingModel: 'model-b', vectorized: true, chunked: true };
    mockGetFabFileByIdFromServer.mockResolvedValue(freshFile);

    renderPanel();
    const handler = getSubscribedHandler();
    await act(async () => {
      await handler({ action: 'update_file_chunk_vector_status', fabFileId: 'dup1', vectorizeStatus: 'complete' });
    });

    expect(mockSetQueriesData).toHaveBeenCalledOnce();
    expect(mockSetQueriesData.mock.calls[0][1](systemFiles)[0]).toEqual(freshFile);
    expect(mockSetWorkBenchFiles).toHaveBeenCalledOnce();
    expect(mockSetWorkBenchFiles.mock.calls[0][1](workBenchFiles)[0]).toEqual(freshFile);
  });

  it('clears pending flags in BOTH stores on a failed rebuild for a dual-membership file', async () => {
    effectiveEmbeddingModel = 'model-b';
    const dual = { ...fab('dup1', 'shared.pdf'), embeddingModel: 'model-a', isChunking: true } as IFabFileDocument;
    systemFiles = [dual];
    workBenchFiles = [dual];

    renderPanel();
    const handler = getSubscribedHandler();
    await act(async () => {
      await handler({
        action: 'update_file_chunk_vector_status',
        fabFileId: 'dup1',
        vectorizeStatus: 'failed',
        failedMessage: 'embedding service unavailable',
      });
    });

    expect(mockSetQueriesData).toHaveBeenCalledOnce();
    expect(mockSetQueriesData.mock.calls[0][1](systemFiles)[0]).toMatchObject({
      isChunking: false,
      isVectorizing: false,
    });
    expect(mockSetWorkBenchFiles).toHaveBeenCalledOnce();
    expect(mockSetWorkBenchFiles.mock.calls[0][1](workBenchFiles)[0]).toMatchObject({
      isChunking: false,
      isVectorizing: false,
    });
  });

  it('clears the pending flags and toasts instead of stranding the row when the refresh fetch fails', async () => {
    effectiveEmbeddingModel = 'model-b';
    workBenchFiles = [{ ...fab('w1', 'roster.pdf'), embeddingModel: 'model-a', isChunking: true } as IFabFileDocument];
    mockGetFabFileByIdFromServer.mockRejectedValue(new Error('network error'));

    renderPanel();
    const handler = getSubscribedHandler();
    await act(async () => {
      await handler({ action: 'update_file_chunk_vector_status', fabFileId: 'w1', vectorizeStatus: 'complete' });
    });

    expect(mockToastError).toHaveBeenCalled();
    expect(mockSetWorkBenchFiles).toHaveBeenCalledOnce();
    const updated = mockSetWorkBenchFiles.mock.calls[0][1](workBenchFiles);
    expect(updated[0]).toMatchObject({ isChunking: false, isVectorizing: false });
  });

  it('marks BOTH rows pending when the reprocessed file is in the system and workbench lists', () => {
    // Both rows are doors to the same unthrottled /api/files/reprocess, so marking only the store
    // the file id happens to resolve to leaves the other button armed mid-rebuild and a stray
    // click buys a second real reset + re-embed.
    effectiveEmbeddingModel = 'model-b';
    const dual = {
      ...fab('dup1', 'shared.pdf'),
      embeddingModel: 'model-a',
      chunked: true,
      vectorized: true,
    } as IFabFileDocument;
    systemFiles = [dual];
    workBenchFiles = [dual];

    renderPanel();
    fireEvent.click(screen.getByTestId('files-section-reprocess-btn-workbench-dup1'));
    mockReprocessMutate.mock.calls[0][1].onSuccess();

    expect(mockSetWorkBenchFiles).toHaveBeenCalledOnce();
    expect(mockSetWorkBenchFiles.mock.calls[0][0]).toBe('s1');
    expect(mockSetWorkBenchFiles.mock.calls[0][1](workBenchFiles)[0]).toMatchObject({
      chunked: false,
      vectorized: false,
      isChunking: true,
    });

    expect(mockSetQueriesData).toHaveBeenCalledOnce();
    expect(mockSetQueriesData.mock.calls[0][1](systemFiles)[0]).toMatchObject({
      chunked: false,
      vectorized: false,
      isChunking: true,
    });
  });

  it('leaves the workbench store untouched for a system file absent from the workbench list', () => {
    // The membership guard must still be a guard: a system-only file has no workbench row to
    // disable, and writing pending state into that store would touch a file the panel is not
    // showing.
    effectiveEmbeddingModel = 'model-b';
    systemFiles = [{ ...fab('sys1', 'policy.pdf'), embeddingModel: 'model-a' } as IFabFileDocument];
    workBenchFiles = [{ ...fab('w1', 'roster.pdf'), embeddingModel: 'model-b' } as IFabFileDocument];

    renderPanel();
    fireEvent.click(screen.getByTestId('files-section-reprocess-btn-system-sys1'));
    mockReprocessMutate.mock.calls[0][1].onSuccess();

    expect(mockSetQueriesData).toHaveBeenCalledOnce();
    expect(mockSetWorkBenchFiles).not.toHaveBeenCalled();
  });
});
