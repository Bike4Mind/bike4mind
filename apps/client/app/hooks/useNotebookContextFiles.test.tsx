import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { IFabFileDocument } from '@bike4mind/common';

const mockMutateAsync = vi.fn();
const session = vi.hoisted(() => ({ current: null as { id: string; knowledgeIds?: string[] } | null }));
const mockToastError = vi.fn();
const mockToastInfo = vi.fn();

vi.mock('sonner', () => ({
  toast: { error: (...a: unknown[]) => mockToastError(...a), info: (...a: unknown[]) => mockToastInfo(...a) },
}));

vi.mock('@client/app/hooks/data/sessions', () => ({
  useUpdateSession: () => ({ mutateAsync: mockMutateAsync }),
}));

vi.mock('@client/app/contexts/SessionsContext', async () => {
  const { create } = await import('zustand');
  interface Store {
    files: Record<string, IFabFileDocument[]>;
    hydrated: Record<string, boolean>;
    setWorkBenchFiles: (sid: string, u: IFabFileDocument[] | ((p: IFabFileDocument[]) => IFabFileDocument[])) => void;
    getWorkBenchFiles: (sid: string) => IFabFileDocument[];
    isWorkBenchHydrated: (sid: string) => boolean;
  }
  const useWorkBenchStore = create<Store>((set, get) => ({
    files: {},
    hydrated: {},
    setWorkBenchFiles: (sid, u) =>
      set(s => ({
        files: { ...s.files, [sid]: typeof u === 'function' ? u(s.files[sid] ?? []) : u },
      })),
    getWorkBenchFiles: (sid: string) => get().files[sid] ?? [],
    isWorkBenchHydrated: (sid: string) => get().hydrated[sid] ?? false,
  }));
  const setCurrentSession = (update: (prev: typeof session.current) => typeof session.current) => {
    session.current = update(session.current);
  };
  return {
    useWorkBenchStore,
    useSessions: () => ({ setCurrentSession }),
  };
});

import { useNotebookContextFiles } from './useNotebookContextFiles';
import { useWorkBenchStore } from '@client/app/contexts/SessionsContext';

const SID = 'session-1';
const file = (id: string): IFabFileDocument => ({ id, fileName: `${id}.pdf` }) as IFabFileDocument;
const ids = (sid = SID) =>
  useWorkBenchStore
    .getState()
    .getWorkBenchFiles(sid)
    .map(f => f.id);

describe('useNotebookContextFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMutateAsync.mockReset().mockResolvedValue({});
    session.current = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- resetting the test double's state
    (useWorkBenchStore as any).setState({ files: {}, hydrated: { [SID]: true } });
  });

  it('appends the file and persists only that file as an addition', async () => {
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addToNotebookContext(SID, file('a'));
    });

    expect(ids()).toEqual(['a']);
    expect(mockMutateAsync).toHaveBeenCalledWith({
      id: SID,
      knowledgeIds: ['a'],
      knowledgeIdsMode: 'add',
      propagateToProjects: true,
    });
  });

  it('defaults to propagating, and forwards false for automatic promotion', async () => {
    // The guard this locks: an auto-promoted upload must not fan out to the projects
    // containing this notebook. Dropping the option, or defaulting it to true, sends
    // propagateToProjects: true and shares the file with every project member.
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addToNotebookContext(SID, file('a'), { propagateToProjects: false });
    });

    expect(mockMutateAsync).toHaveBeenCalledWith({
      id: SID,
      knowledgeIds: ['a'],
      knowledgeIdsMode: 'add',
      propagateToProjects: false,
    });
  });

  it('attaches an image once its scan is clean', async () => {
    const { result } = renderHook(() => useNotebookContextFiles());
    const cleanImage = { ...file('image'), mimeType: 'image/png', moderationStatus: 'clean' };
    await act(async () => {
      expect(await result.current.addToNotebookContext(SID, cleanImage)).toBe(true);
    });
    expect(ids()).toEqual(['image']);
    expect(mockMutateAsync).toHaveBeenCalledWith({
      id: SID,
      knowledgeIds: ['image'],
      knowledgeIdsMode: 'add',
      propagateToProjects: true,
    });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'pending', moderationStatus: 'pending' },
    { name: 'scanning', moderationStatus: 'scanning' },
    { name: 'blocked', moderationStatus: 'blocked' },
    { name: 'missing', moderationStatus: undefined },
  ])('does not attach an image whose scan is $name', async ({ moderationStatus }) => {
    const { result } = renderHook(() => useNotebookContextFiles());
    const unscannedImage = { ...file('image'), mimeType: 'image/png', moderationStatus };
    await act(async () => {
      expect(await result.current.addToNotebookContext(SID, unscannedImage)).toBe(false);
    });
    expect(ids()).toEqual([]);
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('That image is still being scanned - try again in a moment');
  });

  it('refuses an optimistic session id instead of reporting a write that would vanish', async () => {
    const optimisticId = 'optimistic-session-xyz';
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      expect(await result.current.addToNotebookContext(optimisticId, file('a'))).toBe(false);
    });
    expect(ids(optimisticId)).toEqual([]);
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(mockToastInfo).toHaveBeenCalledWith(
      'This notebook is still saving, so the file was not pinned to it. Pin it once saving finishes.'
    );
  });

  it('attaches before the workbench has hydrated, leaving the session copy alone until the write lands', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- driving the test double's state
    (useWorkBenchStore as any).setState({ hydrated: {} });
    session.current = { id: SID, knowledgeIds: ['pinned', 'a'] };
    mockMutateAsync.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await expect(result.current.addToNotebookContext(SID, file('a'))).rejects.toThrow('boom');
    });
    // 'a' may already be stored, so the failed write must not detach it from the copy.
    expect(session.current?.knowledgeIds).toEqual(['pinned', 'a']);

    await act(async () => {
      expect(await result.current.addToNotebookContext(SID, file('b'))).toBe(true);
    });
    expect(session.current?.knowledgeIds).toEqual(['pinned', 'a', 'b']);
  });

  it('writes once when the same file is added twice before the first write lands', async () => {
    // A real double-click, unlike the sequential case below: the second call starts
    // while the first write is still in flight. It returns on the contents check
    // because the optimistic append is a synchronous store write. Making that append
    // async - or moving it after the await - would let both writes through.
    let releaseFirst: () => void = () => {};
    mockMutateAsync.mockImplementationOnce(
      () =>
        new Promise<object>(res => {
          releaseFirst = () => res({});
        })
    );

    const { result } = renderHook(() => useNotebookContextFiles());
    let first: Promise<void>;
    await act(async () => {
      first = result.current.addToNotebookContext(SID, file('a'));
      await result.current.addToNotebookContext(SID, file('a'));
    });
    await act(async () => {
      releaseFirst();
      await first!;
    });

    expect(ids()).toEqual(['a']);
    expect(mockMutateAsync).toHaveBeenCalledOnce();
  });

  it('writes once for a duplicate add', async () => {
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addToNotebookContext(SID, file('a'));
      await result.current.addToNotebookContext(SID, file('a'));
    });

    expect(ids()).toEqual(['a']);
    expect(mockMutateAsync).toHaveBeenCalledOnce();
  });

  describe('overlapping writes', () => {
    // Applies each request to the stored list when it is released, as the server does.
    const server = { stored: [] as string[], pending: [] as { id: string; finish: () => void; fail: () => void }[] };
    const release = async (id: string, how: 'finish' | 'fail' = 'finish') => {
      const index = server.pending.findIndex(p => p.id === id);
      const [request] = server.pending.splice(index, 1);
      await act(async () => request[how]());
    };

    beforeEach(() => {
      server.stored = [];
      server.pending = [];
      session.current = { id: SID, knowledgeIds: [] };
      mockMutateAsync.mockImplementation(
        ({ knowledgeIds, knowledgeIdsMode }: { knowledgeIds: string[]; knowledgeIdsMode?: 'add' | 'remove' }) =>
          new Promise<object>((resolve, reject) => {
            server.pending.push({
              id: `${knowledgeIdsMode}:${knowledgeIds.join()}`,
              finish: () => {
                if (knowledgeIdsMode === 'add') server.stored = [...new Set([...server.stored, ...knowledgeIds])];
                else if (knowledgeIdsMode === 'remove')
                  server.stored = server.stored.filter(id => !knowledgeIds.includes(id));
                else server.stored = knowledgeIds;
                resolve({});
              },
              fail: () => reject(new Error('boom')),
            });
          })
      );
    });

    it.each([
      ['first add first', ['add:a', 'add:b']],
      ['second add first', ['add:b', 'add:a']],
    ])('keeps both files when they finish %s', async (_label, order) => {
      const { result } = renderHook(() => useNotebookContextFiles());
      let adds: Promise<unknown>;
      act(() => {
        adds = Promise.all([
          result.current.addToNotebookContext(SID, file('a')),
          result.current.addToNotebookContext(SID, file('b')),
        ]);
      });
      for (const id of order) await release(id);
      await adds!;

      expect([...server.stored].sort()).toEqual(['a', 'b']);
      expect(ids()).toEqual(['a', 'b']);
      expect(session.current?.knowledgeIds).toEqual(['a', 'b']);
    });

    it('keeps a detached file removed when an older add of another file finishes', async () => {
      server.stored = ['old'];
      session.current = { id: SID, knowledgeIds: ['old'] };
      useWorkBenchStore.getState().setWorkBenchFiles(SID, [file('old')]);
      const { result } = renderHook(() => useNotebookContextFiles());
      act(() => {
        void result.current.addToNotebookContext(SID, file('a'));
        void result.current.removeFromNotebookContext(SID, 'old');
      });
      await release('remove:old');
      await release('add:a');

      expect(server.stored).toEqual(['a']);
      expect(ids()).toEqual(['a']);
      expect(session.current?.knowledgeIds).toEqual(['a']);
    });

    it('sends a detach only after the pending add of the same file, and does not show it again', async () => {
      const { result } = renderHook(() => useNotebookContextFiles());
      act(() => {
        void result.current.addToNotebookContext(SID, file('a'));
        void result.current.removeFromNotebookContext(SID, 'a');
      });
      expect(server.pending.map(p => p.id)).toEqual(['add:a']);

      await release('add:a');
      expect(ids()).toEqual([]);
      expect(session.current?.knowledgeIds).toEqual([]);

      await release('remove:a');
      expect(server.stored).toEqual([]);
    });

    it('rolls back only the add that failed', async () => {
      const { result } = renderHook(() => useNotebookContextFiles());
      act(() => {
        result.current.addToNotebookContext(SID, file('a')).catch(() => {});
        void result.current.addToNotebookContext(SID, file('b'));
      });
      await release('add:b');
      await release('add:a', 'fail');

      expect(server.stored).toEqual(['b']);
      expect(ids()).toEqual(['b']);
      expect(session.current?.knowledgeIds).toEqual(['b']);
    });
  });

  it('attaches several files in one write', async () => {
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addFilesToNotebookContext(SID, [file('a'), file('b')]);
    });
    expect(mockMutateAsync).toHaveBeenCalledExactlyOnceWith({
      id: SID,
      knowledgeIds: ['a', 'b'],
      knowledgeIdsMode: 'add',
      propagateToProjects: true,
    });
  });

  it('rolls back and reports only the files the server refused', async () => {
    session.current = { id: SID, knowledgeIds: [] };
    mockMutateAsync.mockResolvedValueOnce({ knowledgeIds: ['A'] });
    const onFilesFailed = vi.fn();
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      expect(await result.current.addFilesToNotebookContext(SID, [file('a'), file('b')], { onFilesFailed })).toBe(true);
    });

    expect(ids()).toEqual(['a']);
    expect(session.current?.knowledgeIds).toEqual(['a']);
    expect(onFilesFailed).toHaveBeenCalledExactlyOnceWith([file('b')]);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('resolves false with the default toast when the server refused the only file', async () => {
    mockMutateAsync.mockResolvedValueOnce({ knowledgeIds: [] });
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      expect(await result.current.addToNotebookContext(SID, file('a'))).toBe(false);
    });

    expect(ids()).toEqual([]);
    expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Could not add "a.pdf" to this notebook');
  });

  it('drops only the refused file when the workbench has not hydrated yet', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- driving the test double's state
    (useWorkBenchStore as any).setState({ hydrated: {} });
    session.current = { id: SID, knowledgeIds: ['x'] };
    mockMutateAsync.mockResolvedValueOnce({ knowledgeIds: ['x', 'a'] });
    const onFilesFailed = vi.fn();
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      expect(await result.current.addFilesToNotebookContext(SID, [file('a'), file('b')], { onFilesFailed })).toBe(true);
    });

    expect(ids()).toEqual(['a']);
    expect(session.current?.knowledgeIds).toEqual(['x', 'a']);
    expect(onFilesFailed).toHaveBeenCalledExactlyOnceWith([file('b')]);
  });

  it('keeps a re-added file when an older add of it was refused', async () => {
    session.current = { id: SID, knowledgeIds: [] };
    let answerFirst: (saved: { knowledgeIds: string[] }) => void = () => {};
    mockMutateAsync
      .mockImplementationOnce(() => new Promise<object>(resolve => (answerFirst = resolve)))
      .mockResolvedValueOnce({ knowledgeIds: [] })
      .mockResolvedValueOnce({ knowledgeIds: ['a'] });
    const { result } = renderHook(() => useNotebookContextFiles());
    let writes: Promise<boolean[]>;
    act(() => {
      writes = Promise.all([
        result.current.addToNotebookContext(SID, file('a')),
        result.current.removeFromNotebookContext(SID, 'a'),
        result.current.addToNotebookContext(SID, file('a')),
      ]);
    });
    await act(async () => {
      answerFirst({ knowledgeIds: [] });
      expect(await writes).toEqual([false, true, true]);
    });

    expect(ids()).toEqual(['a']);
    expect(session.current?.knowledgeIds).toEqual(['a']);
  });

  it('rolls the optimistic append back when the write fails', async () => {
    mockMutateAsync.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderHook(() => useNotebookContextFiles());

    await act(async () => {
      await expect(result.current.addToNotebookContext(SID, file('a'))).rejects.toThrow('boom');
    });

    expect(ids()).toEqual([]);
    expect(mockToastError).toHaveBeenCalledOnce();
  });

  it('skips the server write for the not-yet-created notebook but still tracks the file locally', async () => {
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addToNotebookContext('', file('a'));
    });

    expect(ids('')).toEqual(['a']);
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it('removes a file by naming only that file', async () => {
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addToNotebookContext(SID, file('a'));
      await result.current.addToNotebookContext(SID, file('b'));
      await result.current.removeFromNotebookContext(SID, 'a');
    });

    expect(ids()).toEqual(['b']);
    expect(mockMutateAsync).toHaveBeenLastCalledWith({ id: SID, knowledgeIds: ['a'], knowledgeIdsMode: 'remove' });
  });

  it('restores the removed file when the write fails', async () => {
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addToNotebookContext(SID, file('a'));
    });
    mockMutateAsync.mockRejectedValueOnce(new Error('nope'));
    await act(async () => {
      await expect(result.current.removeFromNotebookContext(SID, 'a')).rejects.toThrow('nope');
    });

    expect(ids()).toEqual(['a']);
  });

  it.each([
    ['another notebook', { id: 'other', knowledgeIds: [] as string[] }],
    ['a partial copy without the list', { id: SID }],
  ])('leaves %s untouched', async (_label, current) => {
    session.current = current;
    const { result } = renderHook(() => useNotebookContextFiles());
    await act(async () => {
      await result.current.addToNotebookContext(SID, file('a'));
    });
    expect(session.current).toBe(current);
  });
});
