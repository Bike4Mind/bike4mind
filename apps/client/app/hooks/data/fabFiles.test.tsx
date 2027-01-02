import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { KnowledgeType, type IFabFileDocument } from '@bike4mind/common';
import {
  useBulkDeleteFiles,
  useCreateFabFile,
  useDeleteAllFiles,
  useDeleteFile,
  useGetFabFileContent,
  useGetFabFilesBySessionId,
  useGetFabFilesByQuestId,
  useUpdateFabFile,
} from './fabFiles';
import { fabFileKeys } from './fabFileKeys';
import useSessionLayout, { setPendingMessageFiles } from '@client/app/hooks/useSessionLayout';

const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastWarning = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    warning: (...args: unknown[]) => toastWarning(...args),
  },
}));

// Mock the axios-backed api context - we only care that the GET/DELETE is (or isn't) fired.
const apiGet = vi.fn();
const apiDelete = vi.fn();
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    delete: (...args: unknown[]) => apiDelete(...args),
  },
}));

const updateFabFileOnServer = vi.fn();
const createFabFileOnServerWithUpload = vi.fn();
const deleteFileUtility = vi.fn();
vi.mock('@client/app/utils/filesAPICalls', () => ({
  deleteFileUtility: (...args: unknown[]) => deleteFileUtility(...args),
  createFabFileOnServerWithUpload: (...args: unknown[]) => createFabFileOnServerWithUpload(...args),
  updateFabFileOnServer: (...args: unknown[]) => updateFabFileOnServer(...args),
}));

// The S3 read `getContentFromFabfile` (via fabFileUtils) makes directly - mocked at this boundary,
// rather than the whole fabFileUtils module, so `useGetFabFileContent`'s strict/lenient branching
// runs for real against a real network failure instead of a hand-picked isError value the
// production hook could never actually reach.
const axiosGet = vi.fn();
vi.mock('axios', async importOriginal => {
  const actual = await importOriginal<typeof import('axios')>();
  return {
    ...actual,
    default: { ...actual.default, get: (...args: unknown[]) => axiosGet(...args) },
  };
});

const makeWrapper = (queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => {
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  Wrapper.displayName = 'TestQueryClientWrapper';
  return Wrapper;
};

const renderSession = (sessionId: string, enabled = true) =>
  renderHook(() => useGetFabFilesBySessionId(sessionId, { enabled }), { wrapper: makeWrapper() });

const renderQuest = (questId: string, enabled = true) =>
  renderHook(() => useGetFabFilesByQuestId(questId, { enabled }), { wrapper: makeWrapper() });

describe('useGetFabFilesBySessionId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Regression: when the chat input is hydrated with an optimistic session id
  // (pre-navigation, before the real id is minted) the hook used to fire
  // GET /api/sessions/optimistic-session-*/files which the server rejects
  // with 400 "Invalid session ID format".
  it('does not fetch while sessionId is an optimistic placeholder', () => {
    renderSession('optimistic-session-abc-123');
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('fetches for a real (non-optimistic) sessionId', async () => {
    apiGet.mockResolvedValue({ data: [] });
    renderSession('507f1f77bcf86cd799439011');

    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith('/api/sessions/507f1f77bcf86cd799439011/files');
    });
  });

  it('respects the caller-supplied enabled=false', () => {
    renderSession('507f1f77bcf86cd799439011', false);
    expect(apiGet).not.toHaveBeenCalled();
  });
});

describe('useGetFabFilesByQuestId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Same class of bug on the quest-id sibling: quest ids can be
  // `optimistic-quest-*` placeholders before the server response lands. The
  // guard used to live at the MessageContent.tsx caller; it now lives in the
  // hook so new callers can't re-introduce the 400.
  it('does not fetch while questId is an optimistic placeholder', () => {
    renderQuest('optimistic-quest-abc-123');
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('fetches for a real (non-optimistic) questId', async () => {
    apiGet.mockResolvedValue({ data: [], headers: {} });
    renderQuest('507f1f77bcf86cd799439012');

    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith('/api/quests/507f1f77bcf86cd799439012/files');
    });
  });

  it('respects the caller-supplied enabled=false', () => {
    renderQuest('507f1f77bcf86cd799439012', false);
    expect(apiGet).not.toHaveBeenCalled();
  });
});

describe('useDeleteAllFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setPendingMessageFiles([]);
  });

  // Regression (#1279): pendingMessageFiles is a Zustand snapshot, not backed by the
  // fabFiles query cache, so the ['fabFiles'] invalidation this mutation already does never
  // reaches it - a composer chip attached-but-not-sent this session kept pointing at a
  // deleted FabFile after "Delete All Knowledge".
  it('clears pendingMessageFiles so stale composer chips do not survive the bulk delete', async () => {
    apiDelete.mockResolvedValue({});
    setPendingMessageFiles([
      {
        fabFile: { id: 'file-1', fileName: 'notes.txt', mimeType: 'text/plain' } as IFabFileDocument,
        uploadProgress: 100,
        status: 'complete',
        scope: 'notebook',
        uploadSessionId: 'session-1',
      },
    ]);

    const { result } = renderHook(() => useDeleteAllFiles(), { wrapper: makeWrapper() });
    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(apiDelete).toHaveBeenCalledWith('/api/files');
    expect(useSessionLayout.getState().pendingMessageFiles).toEqual([]);
  });

  // Deleting all files zeroes every tag's file count, so the tag browser's cached counts go
  // stale the same way useDeleteFile/useBulkDeleteFiles already guard against.
  it('invalidates file-tags so per-tag counts do not go stale', async () => {
    apiDelete.mockResolvedValue({});

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    Wrapper.displayName = 'TestQueryClientWrapper';

    const { result } = renderHook(() => useDeleteAllFiles(), { wrapper: Wrapper });
    await act(async () => {
      await result.current.mutateAsync();
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify((call[0] as { queryKey: unknown[] })?.queryKey));
    expect(keys).toContain(JSON.stringify(['file-tags']));
    expect(keys).toContain(JSON.stringify(['studioImageJobs']));
  });
});

describe('useDeleteFile', () => {
  it('invalidates the Studio image jobs, whose list drops jobs with a deleted file', async () => {
    deleteFileUtility.mockResolvedValue(true);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useDeleteFile(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('file-1');
    });
    expect(deleteFileUtility).toHaveBeenCalledWith('file-1');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['studioImageJobs'] });
  });
});

describe('useBulkDeleteFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([false, true])('shows one warning for retained shared files when removed=%s', async removed => {
    apiDelete.mockResolvedValue({
      data: {
        message: '1 file(s) could not be removed',
        results: { deleted: removed ? ['owned'] : [], unshared: [], notFound: [], denied: ['shared'], failed: [] },
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useBulkDeleteFiles(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(['owned', 'shared']);
    });
    expect(toastWarning).toHaveBeenCalledOnce();
    expect(toastWarning).toHaveBeenCalledWith(expect.stringContaining('Shared or read-only files remain visible'), {
      duration: 8000,
    });
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['file-tags'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['studioImageJobs'] });
  });

  it('shows a success toast when the batch actually removed something', async () => {
    apiDelete.mockResolvedValue({
      data: { message: 'Deleted 1 file(s)', results: { deleted: ['f1'], unshared: [], notFound: [], failed: [] } },
    });

    const { result } = renderHook(() => useBulkDeleteFiles(), { wrapper: makeWrapper() });
    await act(async () => {
      await result.current.mutateAsync(['f1']);
    });

    expect(toastSuccess).toHaveBeenCalledWith('Deleted 1 file(s)');
    expect(toastError).not.toHaveBeenCalled();
  });

  // Regression: a batch where every id was notFound (including the access-denied ids that server
  // folds into notFound to avoid leaking their existence) used to render as a green success toast
  // even though nothing was removed.
  it('shows an error toast, not success, when nothing was actually removed', async () => {
    apiDelete.mockResolvedValue({
      data: {
        message: '1 file(s) not found',
        results: { deleted: [], unshared: [], notFound: ['f1'], failed: [] },
      },
    });

    const { result } = renderHook(() => useBulkDeleteFiles(), { wrapper: makeWrapper() });
    await act(async () => {
      await result.current.mutateAsync(['f1']);
    });

    expect(toastError).toHaveBeenCalledWith('1 file(s) not found');
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  // Regression: a batch that deleted some files but also failed on others used to render a plain
  // green success toast, masking a mostly-failed destructive operation.
  it('shows a warning toast, not success, when some deletes failed alongside real deletions', async () => {
    apiDelete.mockResolvedValue({
      data: {
        message: 'Deleted 1 file(s), Failed to process 9 file(s)',
        results: {
          deleted: ['f1'],
          unshared: [],
          notFound: [],
          failed: Array.from({ length: 9 }, (_, i) => ({ id: `f${i + 2}`, error: 'boom' })),
        },
      },
    });

    const { result } = renderHook(() => useBulkDeleteFiles(), { wrapper: makeWrapper() });
    await act(async () => {
      await result.current.mutateAsync(['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10']);
    });

    expect(toastWarning).toHaveBeenCalledWith('Deleted 1 file(s), Failed to process 9 file(s)');
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('useUpdateFabFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // PUT /api/files/[id] replaces the whole tags array, and the tag list's fileCount is derived
  // from the files that carry each tag - so this route going through without refreshing the tag
  // surfaces leaves every per-tag count stale. The bare prefix also covers ['file-tags','counts'].
  it('invalidates the tag surfaces, whose counts this route can change', async () => {
    updateFabFileOnServer.mockResolvedValue({ id: 'f1' });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    Wrapper.displayName = 'TestQueryClientWrapper';

    const { result } = renderHook(() => useUpdateFabFile(), { wrapper: Wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: 'f1', tags: [{ name: 'invoices', strength: 1 }] });
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify((call[0] as { queryKey: unknown[] })?.queryKey));
    expect(keys).toContain(JSON.stringify(['file-tags']));
  });
});

describe('useGetFabFileContent', () => {
  const file = (over: Partial<IFabFileDocument> = {}): IFabFileDocument =>
    ({
      id: 'file-a',
      fileName: 'a.md',
      mimeType: 'text/markdown',
      fileUrl: 'https://example.com/a.md',
      ...over,
    }) as IFabFileDocument;

  const arrayBufferOf = (text: string) => new TextEncoder().encode(text).buffer;

  beforeEach(() => {
    vi.clearAllMocks();
    apiGet.mockResolvedValue({ data: [] });
  });

  it('strict: surfaces a failed S3 read as isError rather than an empty document', async () => {
    axiosGet.mockRejectedValue(new Error('expired presigned URL'));

    const { result } = renderHook(() => useGetFabFileContent(file(), { strict: true }), { wrapper: makeWrapper() });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });

  it('strict: still resolves a successfully-read empty document to "" rather than an error', async () => {
    axiosGet.mockResolvedValue({ data: arrayBufferOf('') });

    const { result } = renderHook(() => useGetFabFileContent(file(), { strict: true }), { wrapper: makeWrapper() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBe('');
  });

  it('lenient (default): a failed S3 read resolves to "" rather than isError, unchanged from before', async () => {
    axiosGet.mockRejectedValue(new Error('expired presigned URL'));

    const { result } = renderHook(() => useGetFabFileContent(file()), { wrapper: makeWrapper() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBe('');
  });
});

describe('useCreateFabFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createFabFileOnServerWithUpload.mockReset();
  });

  const uploadItems = () =>
    Array.from({ length: 7 }, (_, index) => ({
      file: new File(['text'], `${index}.txt`, { type: 'text/plain' }),
      type: KnowledgeType.FILE,
      fileName: `${index}.txt`,
      mimeType: 'text/plain',
      fileSize: 4,
    }));

  it('bounds concurrent uploads and preserves input order when they finish out of order', async () => {
    const pending: Array<{ resolve: (value: IFabFileDocument) => void }> = [];
    createFabFileOnServerWithUpload.mockImplementation(
      () => new Promise<IFabFileDocument>(resolve => pending.push({ resolve }))
    );
    const { result } = renderHook(() => useCreateFabFile(), { wrapper: makeWrapper() });
    const items = uploadItems();
    let uploads: Promise<IFabFileDocument[]>;
    act(() => {
      uploads = result.current.mutateAsync(items);
    });
    await waitFor(() => expect(createFabFileOnServerWithUpload).toHaveBeenCalledTimes(5));
    await act(async () => {
      for (const index of [4, 3, 2, 1, 0]) {
        pending[index].resolve({ id: String(index) } as IFabFileDocument);
      }
    });
    await waitFor(() => expect(createFabFileOnServerWithUpload).toHaveBeenCalledTimes(7));
    await act(async () => {
      pending[6].resolve({ id: '6' } as IFabFileDocument);
      pending[5].resolve({ id: '5' } as IFabFileDocument);
      expect((await uploads!).map(file => file.id)).toEqual(['0', '1', '2', '3', '4', '5', '6']);
    });
    expect(toastSuccess).toHaveBeenCalledWith('Uploaded: 7 files');
  });

  it('keeps the exact error when the only file in the request fails', async () => {
    const refusal = new Error('Upload limit reached');
    createFabFileOnServerWithUpload.mockRejectedValue(refusal);
    const { result } = renderHook(() => useCreateFabFile(), { wrapper: makeWrapper() });
    await expect(result.current.mutateAsync(uploadItems().slice(0, 1))).rejects.toBe(refusal);
  });

  it('waits for active uploads and starts no further group after a refusal', async () => {
    const pending: Array<{
      resolve: (value: IFabFileDocument) => void;
      reject: (error: Error) => void;
    }> = [];
    createFabFileOnServerWithUpload.mockImplementation(
      () => new Promise<IFabFileDocument>((resolve, reject) => pending.push({ resolve, reject }))
    );
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useCreateFabFile(), { wrapper });
    let settled = false;
    let failure: unknown;
    act(() => {
      void result.current.mutateAsync(uploadItems()).catch(error => {
        settled = true;
        failure = error;
      });
    });
    await waitFor(() => expect(createFabFileOnServerWithUpload).toHaveBeenCalledTimes(5));
    const refusal = new Error('Upload limit reached');
    await act(async () => {
      pending[0].reject(refusal);
    });
    expect(settled).toBe(false);
    await act(async () => {
      for (const index of [1, 2, 3, 4]) pending[index].resolve({ id: String(index) } as IFabFileDocument);
    });
    await waitFor(() => expect(settled).toBe(true));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Uploaded 4 of 7 files; Upload limit reached');
    expect((failure as Error).cause).toBe(refusal);
    expect(createFabFileOnServerWithUpload).toHaveBeenCalledTimes(5);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['fabFiles'] });
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe('notebook file lists', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const listed = [{ id: 'mine', userId: 'u1' }, { id: 'theirs' }];
  const marked = [
    { id: 'mine', userId: 'u1' },
    { id: 'theirs', listingOnly: true },
  ];

  it('marks the reduced records of the session list', async () => {
    apiGet.mockResolvedValue({ data: listed });
    const { result } = renderSession('507f1f77bcf86cd799439011');

    await waitFor(() => expect(result.current.data).toEqual(marked));
  });

  it.each([
    [{ 'x-omitted-file-count': '2' }, 2],
    [{}, 0],
  ])('reads the omitted count of the quest list from %o', async (headers, omittedCount) => {
    apiGet.mockResolvedValue({ data: listed, headers });
    const { result } = renderQuest('507f1f77bcf86cd799439012');

    await waitFor(() => expect(result.current.data).toEqual({ files: marked, omittedCount }));
  });

  // forgetNotebookFiles finds the per-file copies by this mark.
  it.each([
    ['session', () => useGetFabFilesBySessionId('507f1f77bcf86cd799439011')],
    ['quest', () => useGetFabFilesByQuestId('507f1f77bcf86cd799439012')],
  ])('marks the per-file cache entries the %s list seeds', async (_list, useList) => {
    apiGet.mockResolvedValue({ data: listed, headers: {} });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderHook(() => void useList(), { wrapper: makeWrapper(queryClient) });

    await waitFor(() => expect(queryClient.getQueryData(fabFileKeys.doc('theirs'))).toEqual(marked[1]));
    expect(queryClient.getQueryData(fabFileKeys.doc('mine'))).toEqual(marked[0]);
  });
});
