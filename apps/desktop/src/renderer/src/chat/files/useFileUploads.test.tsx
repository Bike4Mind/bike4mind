// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountFilesApi, AccountFileUploadProgress } from '@shared/accountFiles';
import { MAX_ACCOUNT_FILE_UPLOAD_BYTES, MAX_ACCOUNT_FILE_UPLOADS } from '@shared/accountFiles';
import { useFileUploads, type FileUploads } from './useFileUploads';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

function Probe(props: { api: AccountFilesApi; accountKey: string; onRender(value: FileUploads): void }) {
  props.onRender(useFileUploads(props.api, props.accountKey, true));
  return null;
}

function fakeApi() {
  let listener: ((progress: AccountFileUploadProgress) => void) | null = null;
  let next = 0;
  const api = {
    upload: vi.fn<AccountFilesApi['upload']>(async inputs => ({
      ok: true,
      uploads: inputs.map(() => ({ uploadId: `u${++next}`, name: `file-${next}` })),
    })),
    cancelUpload: vi.fn(async () => {}),
    onUploadProgress: vi.fn((fn: (progress: AccountFileUploadProgress) => void) => {
      listener = fn;
      return () => {};
    }),
  } as unknown as AccountFilesApi & {
    upload: ReturnType<typeof vi.fn>;
    cancelUpload: ReturnType<typeof vi.fn>;
  };
  return { api, emit: (progress: AccountFileUploadProgress) => act(() => listener?.(progress)) };
}

function render(api: AccountFilesApi, accountKey = 'user-1') {
  const result: { current: FileUploads | null } = { current: null };
  root ??= createRoot(document.createElement('div'));
  act(() => root?.render(<Probe api={api} accountKey={accountKey} onRender={value => (result.current = value)} />));
  return result;
}

describe('useFileUploads', () => {
  it('splits a large drop into batches the IPC schema accepts and refuses oversized bytes', async () => {
    const { api } = fakeApi();
    const result = render(api);
    const paths = Array.from({ length: MAX_ACCOUNT_FILE_UPLOADS + 1 }, (_, n) => ({
      source: 'path' as const,
      path: `/tmp/${n}.txt`,
    }));
    const huge = {
      source: 'bytes' as const,
      name: 'huge.bin',
      data: new Uint8Array(MAX_ACCOUNT_FILE_UPLOAD_BYTES + 1),
    };
    await act(() => result.current!.start([...paths, huge]));
    expect(api.upload.mock.calls.map(([inputs]) => inputs.length)).toEqual([MAX_ACCOUNT_FILE_UPLOADS, 1]);
    expect(result.current!.notice).toBe('Larger than your upload limit');
    expect(result.current!.rows).toHaveLength(MAX_ACCOUNT_FILE_UPLOADS + 1);
  });

  it('shows a notice instead of an unhandled rejection when the upload call throws', async () => {
    const { api } = fakeApi();
    api.upload.mockRejectedValueOnce(new Error('schema'));
    const result = render(api);
    await act(() => result.current!.start([{ source: 'path', path: '/tmp/a.txt' }]));
    expect(result.current!.notice).toBe("Couldn't upload this file");
  });

  it('starts no further batch and cancels the in-flight one after an account change', async () => {
    const { api } = fakeApi();
    let release: () => void = () => {};
    api.upload.mockImplementationOnce(
      inputs =>
        new Promise(resolve => {
          release = () =>
            resolve({ ok: true, uploads: inputs.map((_: unknown, n: number) => ({ uploadId: `old${n}`, name: 'x' })) });
        })
    );
    const result = render(api);
    const paths = Array.from({ length: MAX_ACCOUNT_FILE_UPLOADS + 1 }, (_, n) => ({
      source: 'path' as const,
      path: `/tmp/${n}.txt`,
    }));
    let started: Promise<void> = Promise.resolve();
    act(() => void (started = result.current!.start(paths)));
    const after = render(api, 'user-2');
    await act(async () => {
      release();
      await started;
    });
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.cancelUpload).toHaveBeenCalledTimes(MAX_ACCOUNT_FILE_UPLOADS);
    expect(after.current!.rows).toEqual([]);
  });

  it('ignores progress from uploads started under the previous account', async () => {
    const { api, emit } = fakeApi();
    let result = render(api);
    await act(() => result.current!.start([{ source: 'path', path: '/tmp/a.txt' }]));
    expect(result.current!.rows.map(row => row.uploadId)).toEqual(['u1']);
    result = render(api, 'user-2');
    expect(result.current!.rows).toEqual([]);
    emit({ uploadId: 'u1', name: 'file-1', state: 'uploading' });
    emit({ uploadId: 'u1', name: 'file-1', state: 'failed', refusal: 'signed-out' });
    expect(result.current!.rows).toEqual([]);
    emit({ uploadId: 'u9', name: 'new.txt', state: 'uploading' });
    expect(result.current!.rows.map(row => row.uploadId)).toEqual(['u9']);
  });
});
