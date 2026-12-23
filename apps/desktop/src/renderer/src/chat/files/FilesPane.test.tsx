// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountFile, AccountFilesApi } from '@shared/accountFiles';
import { FILE_DRAG_TYPE } from './fileDrag';
import { FilesPane, type FilesPaneProps } from './FilesPane';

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
const file = (id: string, extra: Partial<AccountFile> = {}): AccountFile => ({
  id,
  name: `${id}.pdf`,
  mimeType: 'application/pdf',
  size: 1024,
  moderation: 'clean',
  createdAt: new Date().toISOString(),
  ...extra,
});

const FILES = [file('a'), file('b'), file('scan', { moderation: 'scanning' }), file('big')];

function fakeApi(files: AccountFile[]): AccountFilesApi {
  const api: Pick<AccountFilesApi, 'list' | 'preview'> = {
    list: vi.fn<AccountFilesApi['list']>(async () => ({ ok: true, files, nextCursor: null })),
    preview: vi.fn<AccountFilesApi['preview']>(async () => ({ ok: true, preview: { kind: 'none' } })),
  };
  // The pane reads only list and preview.
  return api as AccountFilesApi;
}

async function mount(props: Partial<FilesPaneProps> = {}) {
  const all: FilesPaneProps = {
    variant: 'docked',
    api: fakeApi(FILES),
    accountKey: 'acct-1',
    attachedIds: new Set(['b']),
    onToggle: vi.fn(),
    rowState: f => (f.id === 'big' ? { pickable: false, reason: 'Too large to attach' } : { pickable: true }),
    onOpenFiles: vi.fn(),
    onClose: vi.fn(),
    ...props,
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <FilesPane {...all} />
      </CssVarsProvider>
    )
  );
  await act(async () => {});
  return all;
}

const key = (el: HTMLElement, k: string) =>
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });

function dragStart(el: HTMLElement) {
  const data = new Map<string, string>();
  const event = new Event('dragstart', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { setData: (t: string, v: string) => data.set(t, v), effectAllowed: 'all' },
  });
  act(() => {
    el.dispatchEvent(event);
  });
  return { data, prevented: event.defaultPrevented };
}

describe('FilesPane', () => {
  it('ticks the attached rows and leaves the rest unticked', async () => {
    await mount();
    expect(byTestId('file-row-b')?.getAttribute('aria-selected')).toBe('true');
    expect(byTestId('file-row-a')?.getAttribute('aria-selected')).toBe('false');
    expect(byTestId('files-list-pane')).not.toBeNull();
    expect(byTestId('file-row-more-a')).toBeNull();
  });

  it('toggles a pickable row by click, Enter and Space', async () => {
    const props = await mount();
    const row = byTestId('file-row-a')!;
    act(() => row.click());
    await key(row, 'Enter');
    await key(row, ' ');
    expect(props.onToggle).toHaveBeenCalledTimes(3);
    expect(vi.mocked(props.onToggle).mock.calls.every(([f]) => f.id === 'a')).toBe(true);
  });

  it('ignores rows the caller or the safety scan marks unavailable, safety caption first', async () => {
    const props = await mount({
      rowState: () => ({ pickable: false, reason: 'Too large to attach' }),
    });
    for (const id of ['big', 'scan']) {
      const row = byTestId(`file-row-${id}`)!;
      act(() => row.click());
      await key(row, 'Enter');
      await key(row, ' ');
      expect(row.getAttribute('aria-disabled')).toBe('true');
    }
    expect(props.onToggle).not.toHaveBeenCalled();
    expect(byTestId('file-row-meta-big')?.textContent).toBe('Too large to attach');
    expect(byTestId('file-row-meta-scan')?.textContent).toBe('Still being checked');
  });

  it('lets an attached row that became unavailable be unticked, and dims only unattached ones', async () => {
    const props = await mount({ attachedIds: new Set(['big']) });
    expect(byTestId('file-row-check-big')?.querySelector('input')?.disabled).toBe(false);
    expect(byTestId('file-row-check-scan')?.querySelector('input')?.disabled).toBe(true);
    act(() => byTestId('file-row-big')?.click());
    expect(props.onToggle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'big' }));
  });

  it('drops the previous account rows when the new account fails to load', async () => {
    const props = await mount();
    expect(byTestId('file-row-a')).not.toBeNull();
    const failing = fakeApi([]);
    vi.mocked(failing.list).mockResolvedValue({ ok: false, reason: 'failed' });
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <FilesPane {...props} api={failing} accountKey="acct-2" />
        </CssVarsProvider>
      )
    );
    await act(async () => {});
    expect(byTestId('file-row-a')).toBeNull();
    expect(byTestId('files-pane-error')).not.toBeNull();
  });

  it('does not keep unfiltered rows behind a failed search', async () => {
    const api = fakeApi(FILES);
    await mount({ api });
    vi.mocked(api.list).mockResolvedValue({ ok: false, reason: 'offline' });
    const input = byTestId('files-pane-search-input') as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'budget');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    await act(async () => {});
    expect(byTestId('file-row-a')).toBeNull();
    expect(byTestId('files-pane-error')?.textContent).toContain("You're offline");
  });

  it('shows the default hint, or the caller note in its place', async () => {
    await mount();
    expect(byTestId('files-pane-footer-note')?.textContent).toBe('Click or drag a file into the chat');
    act(() => root?.unmount());
    await mount({ footerNote: 'Attach up to 10 files' });
    expect(byTestId('files-pane-footer-note')?.textContent).toBe('Attach up to 10 files');
  });

  it('calls onOpenFiles from the footer link and onClose on Escape', async () => {
    const props = await mount();
    act(() => byTestId('files-pane-open-files-link')!.click());
    expect(props.onOpenFiles).toHaveBeenCalledTimes(1);
    await key(byTestId('file-row-a')!, 'Escape');
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('docks at the Studio pane width or stacks full width', async () => {
    await mount();
    expect(byTestId('files-pane')?.dataset.variant).toBe('docked');
    expect(getComputedStyle(byTestId('files-pane')!).width).toBe('360px');
    act(() => root?.unmount());
    await mount({ variant: 'stacked' });
    expect(byTestId('files-pane')?.dataset.variant).toBe('stacked');
    expect(getComputedStyle(byTestId('files-pane')!).width).toBe('100%');
  });

  it('drags a pickable row with its id under our own type, and refuses an unavailable one', async () => {
    await mount();
    const ok = dragStart(byTestId('file-row-a')!);
    expect(ok.data.get(FILE_DRAG_TYPE)).toBe('a');
    expect(ok.prevented).toBe(false);
    const blocked = dragStart(byTestId('file-row-big')!);
    expect(blocked.data.size).toBe(0);
    expect(blocked.prevented).toBe(true);
  });
});
