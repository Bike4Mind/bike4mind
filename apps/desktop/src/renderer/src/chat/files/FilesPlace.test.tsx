// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountFile, AccountFilesApi } from '@shared/accountFiles';
import { FilesPlace } from './FilesPlace';
import type { FileUploadRow, FileUploads } from './useFileUploads';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = '';
});

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => {});
const file = (id: string, extra: Partial<AccountFile> = {}): AccountFile => ({
  id,
  name: `${id}.pdf`,
  mimeType: 'application/pdf',
  size: 1024,
  moderation: 'clean',
  createdAt: new Date().toISOString(),
  ...extra,
});

function fakeApi(files: AccountFile[], overrides: Partial<AccountFilesApi> = {}): AccountFilesApi {
  return {
    list: vi.fn<AccountFilesApi['list']>(async () => ({ ok: true, files, nextCursor: null })),
    get: vi.fn<AccountFilesApi['get']>(async id => {
      const found = files.find(row => row.id === id);
      return found ? { ok: true, file: found } : { ok: false, reason: 'not-found' };
    }),
    preview: vi.fn<AccountFilesApi['preview']>(async () => ({ ok: true, preview: { kind: 'none' } })),
    rename: vi.fn<AccountFilesApi['rename']>(async ({ id, fileName }) => ({
      ok: true,
      file: file(id, { name: fileName }),
    })),
    delete: vi.fn<AccountFilesApi['delete']>(async () => ({ ok: true })),
    bulkDelete: vi.fn<AccountFilesApi['bulkDelete']>(async ids => ({
      ok: true,
      deleted: ids.slice(1),
      unshared: [],
      notFound: [],
      failed: ids.slice(0, 1),
    })),
    download: vi.fn<AccountFilesApi['download']>(async () => ({ ok: true, path: '/Users/me/Downloads/a.pdf' })),
    downloadMany: vi.fn<AccountFilesApi['downloadMany']>(async () => ({
      ok: true,
      folder: null,
      saved: 0,
      failed: [],
    })),
    reveal: vi.fn(async () => true),
    open: vi.fn<AccountFilesApi['open']>(async () => ({ ok: true })),
    upload: vi.fn<AccountFilesApi['upload']>(async () => ({ ok: true, uploads: [] })),
    cancelUpload: vi.fn(async () => {}),
    onUploadProgress: vi.fn(() => () => {}),
    ...overrides,
  };
}

const uploads = (extra: Partial<FileUploads> = {}): FileUploads => ({
  rows: [],
  landed: 0,
  notice: null,
  clearNotice: () => {},
  start: vi.fn(async () => {}),
  retry: () => {},
  dismiss: () => {},
  ...extra,
});

type PlaceProps = Partial<React.ComponentProps<typeof FilesPlace>>;

const place = (api: AccountFilesApi | undefined, props: PlaceProps) => (
  <CssVarsProvider>
    <FilesPlace
      api={api}
      uploads={uploads()}
      online
      introVisible={false}
      onDismissIntro={() => {}}
      onShowGenerated={() => {}}
      {...props}
    />
  </CssVarsProvider>
);

async function mount(api: AccountFilesApi | undefined, props: PlaceProps = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(place(api, props)));
  await flush();
}

async function rerender(api: AccountFilesApi | undefined, props: PlaceProps) {
  await act(async () => root?.render(place(api, props)));
  await flush();
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const key = (target: Element | null | Window, init: KeyboardEventInit) =>
  act(() => {
    target?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });

describe('the Files place', () => {
  it('shows the empty state for an account with no files', async () => {
    await mount(fakeApi([]));
    expect(byTestId('files-empty')?.textContent).toContain('No files yet');
  });

  it('says why when the list fails, and retries', async () => {
    const api = fakeApi([], { list: vi.fn(async () => ({ ok: false as const, reason: 'failed' as const })) });
    await mount(api);
    expect(byTestId('files-error')?.textContent).toContain("Couldn't load your files");
    await act(async () => byTestId('files-retry-btn')?.click());
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('asks a signed-out user to sign in, and an offline one to connect', async () => {
    await mount(fakeApi([], { list: vi.fn(async () => ({ ok: false as const, reason: 'signed-out' as const })) }));
    expect(byTestId('files-signed-out')?.textContent).toContain('Sign in to see your files');
    act(() => root?.unmount());
    await mount(fakeApi([file('a')]), { online: false });
    expect(byTestId('files-offline-line')?.textContent).toBe("You're offline");
    expect(byTestId('files-upload-btn')?.hasAttribute('disabled')).toBe(true);
  });

  it('sends the search after a pause and says when nothing matches', async () => {
    const api = fakeApi([]);
    await mount(api);
    typeInto(byTestId('files-search-input') as HTMLInputElement, 'budget');
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    expect(api.list).toHaveBeenLastCalledWith({ search: 'budget' });
    expect(byTestId('files-no-match')?.textContent).toContain('No files match "budget"');
  });

  it('disables Open and Download for a file still being checked', async () => {
    await mount(fakeApi([file('a', { moderation: 'pending' })]));
    await act(async () => byTestId('file-row-a')?.click());
    expect(byTestId('file-details')).not.toBeNull();
    expect(byTestId('file-details-open-btn')?.hasAttribute('disabled')).toBe(true);
    expect(byTestId('file-details-download-btn')?.hasAttribute('disabled')).toBe(true);
  });

  it('renames keeping the ending, and Esc cancels', async () => {
    const api = fakeApi([file('a')]);
    await mount(api);
    key(byTestId('file-row-a'), { key: 'F2' });
    const input = byTestId('file-rename-input') as HTMLInputElement;
    typeInto(input, 'report');
    await act(async () => key(input, { key: 'Enter' }));
    expect(api.rename).toHaveBeenCalledExactlyOnceWith({ id: 'a', fileName: 'report.pdf' });
    expect(byTestId('file-rename-dialog')).toBeNull();
    key(byTestId('file-row-a'), { key: 'F2' });
    key(byTestId('file-rename-input'), { key: 'Escape' });
    expect(byTestId('file-rename-dialog')).toBeNull();
    expect(api.rename).toHaveBeenCalledTimes(1);
  });

  it('deletes several, keeps the failed ones ticked and says how many failed', async () => {
    const api = fakeApi([file('a'), file('b')]);
    await mount(api);
    act(() => byTestId('file-row-check-a')?.querySelector('input')?.click());
    act(() => byTestId('file-row-check-b')?.querySelector('input')?.click());
    expect(byTestId('files-selection-count')?.textContent).toBe('2 selected');
    act(() => byTestId('files-selection-delete-btn')?.click());
    expect(byTestId('file-delete-dialog')?.textContent).toContain('Delete 2 files?');
    await act(async () => byTestId('file-delete-confirm-btn')?.click());
    await flush();
    expect(api.bulkDelete).toHaveBeenCalledExactlyOnceWith(['a', 'b']);
    expect(byTestId('file-row-b')).toBeNull();
    expect(byTestId('files-selection-count')?.textContent).toBe('1 selected');
    expect(byTestId('files-message')?.textContent).toContain("Deleted 1 file. 1 couldn't be deleted.");
  });

  it('says a shared file was removed from the list, not deleted', async () => {
    const api = fakeApi([file('a'), file('b')], {
      bulkDelete: vi.fn<AccountFilesApi['bulkDelete']>(async () => ({
        ok: true,
        deleted: [],
        unshared: ['a', 'b'],
        notFound: [],
        failed: [],
      })),
    });
    await mount(api);
    act(() => byTestId('file-row-check-a')?.querySelector('input')?.click());
    act(() => byTestId('file-row-check-b')?.querySelector('input')?.click());
    act(() => byTestId('files-selection-delete-btn')?.click());
    await act(async () => byTestId('file-delete-confirm-btn')?.click());
    await flush();
    expect(byTestId('files-message')?.textContent).toContain('Removed 2 files shared with you');
    expect(byTestId('files-message')?.textContent).not.toContain('Deleted');
  });

  it('counts failed downloads and offers no folder when nothing was saved', async () => {
    const api = fakeApi([file('a'), file('b')], {
      downloadMany: vi.fn<AccountFilesApi['downloadMany']>(async () => ({
        ok: true,
        folder: '/Users/me/Downloads',
        saved: 0,
        failed: ['a', 'b'],
      })),
    });
    await mount(api);
    act(() => byTestId('file-row-check-a')?.querySelector('input')?.click());
    act(() => byTestId('file-row-check-b')?.querySelector('input')?.click());
    await act(async () => byTestId('files-selection-download-btn')?.click());
    await flush();
    expect(byTestId('files-message')?.textContent).toContain("Couldn't download these files");
    expect(byTestId('files-message')?.textContent).not.toContain('Show in');
  });

  it('reports a partly failed download beside what was saved', async () => {
    const api = fakeApi([file('a'), file('b')], {
      downloadMany: vi.fn<AccountFilesApi['downloadMany']>(async () => ({
        ok: true,
        folder: '/Users/me/Downloads',
        saved: 1,
        failed: ['b'],
      })),
    });
    await mount(api);
    act(() => byTestId('file-row-check-a')?.querySelector('input')?.click());
    act(() => byTestId('file-row-check-b')?.querySelector('input')?.click());
    await act(async () => byTestId('files-selection-download-btn')?.click());
    await flush();
    expect(byTestId('files-message')?.textContent).toContain("Saved 1 file. 1 couldn't be downloaded.");
    expect(byTestId('files-message')?.textContent).toContain('Show in');
  });

  it('ticks with Space, clears with Esc, and takes Mod+F before the chat find', async () => {
    await mount(fakeApi([file('a'), file('b')]));
    key(byTestId('file-row-a'), { key: ' ' });
    expect(byTestId('files-selection-count')?.textContent).toBe('1 selected');
    key(byTestId('file-row-a'), { key: 'Escape' });
    expect(byTestId('files-selection-bar')).toBeNull();
    const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(byTestId('files-search-input'));
  });

  it('shows the intro note and hands over Show generated', async () => {
    const onShowGenerated = vi.fn();
    await mount(fakeApi([file('a')]), { introVisible: true, onShowGenerated });
    expect(byTestId('files-intro-note')?.textContent).toContain('Library is now part of Files.');
    act(() => byTestId('files-intro-show-generated-btn')?.click());
    expect(onShowGenerated).toHaveBeenCalledTimes(1);
  });

  it('lists running and failed uploads with their step or reason', async () => {
    await mount(fakeApi([file('a')]), {
      uploads: uploads({
        rows: [
          { uploadId: 'u1', name: 'one.txt', state: 'queued' },
          { uploadId: 'u2', name: 'two.txt', state: 'failed', refusal: 'quota' },
        ],
      }),
    });
    expect(byTestId('files-upload-u1')?.textContent).toContain('Waiting...');
    expect(byTestId('files-upload-u2')?.textContent).toContain('Your Bike4Mind storage is full');
  });
});

describe('the Files place reload after uploads', () => {
  const queued = (uploadId: string): FileUploadRow => ({ uploadId, name: `${uploadId}.txt`, state: 'queued' });
  const failed = (uploadId: string): FileUploadRow => ({
    uploadId,
    name: `${uploadId}.txt`,
    state: 'failed',
    refusal: 'quota',
  });
  const show = (api: AccountFilesApi, rows: FileUploadRow[], landed: number) =>
    (root ? rerender : mount)(api, { uploads: uploads({ rows, landed }) });

  it('reloads the list once when a multi-file drop drains', async () => {
    const api = fakeApi([file('a')]);
    await show(api, [queued('u1'), queued('u2'), queued('u3')], 0);
    expect(api.list).toHaveBeenCalledTimes(1);

    await show(api, [queued('u2'), queued('u3')], 1);
    await show(api, [queued('u3')], 2);
    expect(api.list).toHaveBeenCalledTimes(1);

    await show(api, [], 3);
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(api.list).toHaveBeenLastCalledWith({});
  });

  it('still reloads once when an upload fails mid-queue', async () => {
    const api = fakeApi([file('a')]);
    await show(api, [failed('u1'), { ...queued('u2'), state: 'uploading' }], 0);
    await show(api, [failed('u1')], 1);
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(byTestId('files-upload-dismiss-u1')).not.toBeNull();
  });

  it('does not reload when every upload fails', async () => {
    const api = fakeApi([file('a')]);
    await show(api, [queued('u1'), queued('u2')], 0);
    await show(api, [failed('u1'), failed('u2')], 0);
    expect(api.list).toHaveBeenCalledTimes(1);
  });
});
