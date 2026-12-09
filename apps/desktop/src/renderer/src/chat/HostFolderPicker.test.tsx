// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FolderListing } from '../host/hostChat';
import { desktopTheme } from '../theme';
import { HostFolderPicker, type FolderSource } from './HostFolderPicker';

const servedMethods = vi.hoisted(() => new Set<string>());
vi.mock('../host/hostRegistry', () => ({
  useHostEntries: () => [],
  hostServes: (_hostId: string, method: string) => servedMethods.has(method),
}));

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
window.getComputedStyle = ((element: Element) => (element as HTMLElement).style) as typeof getComputedStyle;

const listings: Record<string, FolderListing> = {
  '/home/me': {
    path: '/home/me',
    parent: '/home',
    entries: [
      { name: 'app', path: '/home/me/app', isGitRepository: true },
      { name: '.cache', path: '/home/me/.cache', isGitRepository: false, isHidden: true },
    ],
  },
  '/home/me/app': { path: '/home/me/app', parent: '/home/me', entries: [], truncated: true },
  '/home/me/fresh': { path: '/home/me/fresh', parent: '/home/me', entries: [] },
  '/home': { path: '/home', parent: null, entries: [{ name: 'me', path: '/home/me', isGitRepository: false }] },
};

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const allByTestId = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const flush = () => act(async () => undefined);
const pathInput = () => byTestId('host-folder-picker-path-input') as HTMLInputElement;
const typeInto = (testId: string, value: string) =>
  act(async () => {
    const input = byTestId(testId) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const press = (testId: string, key: string) =>
  act(async () => {
    byTestId(testId)?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
const typePath = (value: string) => typeInto('host-folder-picker-path-input', value);
const pressEnter = () => press('host-folder-picker-path-input', 'Enter');
const NAME_INPUT = 'host-folder-picker-new-folder-input';

let root: Root | null = null;

async function mount(source: FolderSource, canCreateFolder?: boolean) {
  const onPick = vi.fn();
  const onClose = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <HostFolderPicker
          hostId="devbox"
          hostLabel="Devbox"
          onPick={onPick}
          onClose={onClose}
          source={source}
          canCreateFolder={canCreateFolder}
        />
      </CssVarsProvider>
    )
  );
  await flush();
  return { onPick, onClose };
}

const fakeSource = (overrides: Partial<FolderSource> = {}): FolderSource => ({
  browse: vi.fn(async (_hostId: string, path?: string) => {
    const listing = listings[path ?? '/home/me'];
    if (!listing) throw new Error(`No such folder: ${path}`);
    return listing;
  }),
  recent: vi.fn(async () => [{ path: '/srv/api', name: 'api' }]),
  createFolder: vi.fn(async (_hostId: string, parent: string, name: string) => {
    if (name === 'app') throw new Error(`${parent}/app already exists`);
    return { path: `${parent}/${name}` };
  }),
  ...overrides,
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  servedMethods.clear();
});

describe('HostFolderPicker', () => {
  it('starts at the host home, hides dot folders and offers recent folders first', async () => {
    const source = fakeSource();
    await mount(source);
    expect(source.browse).toHaveBeenCalledWith('devbox', undefined);
    expect(source.recent).toHaveBeenCalledWith('devbox');
    expect(pathInput().value).toBe('/home/me');
    expect(allByTestId('host-folder-picker-entry').map(entry => entry.textContent)).toEqual(['appgit']);
    expect(allByTestId('host-folder-picker-recent-item').map(item => item.textContent)).toEqual(['api']);
  });

  it('walks into a folder, back up, and picks the folder it is in', async () => {
    const { onPick } = await mount(fakeSource());
    await act(async () => allByTestId('host-folder-picker-entry')[0].click());
    expect(pathInput().value).toBe('/home/me/app');
    expect(byTestId('host-folder-picker-empty')).not.toBeNull();
    expect(byTestId('host-folder-picker-truncated')).not.toBeNull();
    await act(async () => byTestId('host-folder-picker-up-btn')?.click());
    expect(pathInput().value).toBe('/home/me');
    await act(async () => byTestId('host-folder-picker-choose-btn')?.click());
    expect(onPick).toHaveBeenCalledWith('/home/me');
  });

  it('browses a typed path on Enter and keeps the listing when the host refuses one', async () => {
    const source = fakeSource();
    await mount(source);
    await typePath('/home/me/app');
    await pressEnter();
    expect(source.browse).toHaveBeenLastCalledWith('devbox', '/home/me/app');
    expect(pathInput().value).toBe('/home/me/app');
    expect(byTestId('host-folder-picker-empty')).not.toBeNull();

    await typePath('/nope');
    await act(async () => byTestId('host-folder-picker-go-btn')?.click());
    expect(byTestId('host-folder-picker-error')?.textContent).toContain('No such folder: /nope');
    expect(pathInput().value).toBe('/nope');
    expect(byTestId('host-folder-picker-truncated')).not.toBeNull();
  });

  it('browses the host home for an empty path', async () => {
    const source = fakeSource();
    await mount(source);
    await act(async () => allByTestId('host-folder-picker-entry')[0].click());
    await typePath('   ');
    await pressEnter();
    expect(source.browse).toHaveBeenLastCalledWith('devbox', undefined);
    expect(pathInput().value).toBe('/home/me');
  });

  it('opens a typed path only once the host resolves it', async () => {
    const { onPick } = await mount(fakeSource());
    await typePath('/nope');
    await act(async () => byTestId('host-folder-picker-choose-btn')?.click());
    expect(onPick).not.toHaveBeenCalled();
    expect(byTestId('host-folder-picker-error')).not.toBeNull();

    await typePath(' /home/me/app ');
    await act(async () => byTestId('host-folder-picker-choose-btn')?.click());
    expect(onPick).toHaveBeenCalledWith('/home/me/app');
  });

  it('offers New folder only when the host serves fs/createDirectory', async () => {
    await mount(fakeSource());
    expect(byTestId('host-folder-picker-entry')).not.toBeNull();
    expect(byTestId('host-folder-picker-new-folder-btn')).toBeNull();
    act(() => root?.unmount());
    servedMethods.add('fs/createDirectory');
    await mount(fakeSource());
    expect(byTestId('host-folder-picker-new-folder-btn')).not.toBeNull();
    act(() => root?.unmount());
    await mount(fakeSource(), false);
    expect(byTestId('host-folder-picker-new-folder-btn')).toBeNull();
  });

  it('creates a folder in the current one and walks into it', async () => {
    const source = fakeSource();
    const { onPick } = await mount(source, true);
    await act(async () => byTestId('host-folder-picker-new-folder-btn')?.click());
    await typeInto(NAME_INPUT, ' fresh ');
    await press(NAME_INPUT, 'Enter');
    expect(source.createFolder).toHaveBeenCalledWith('devbox', '/home/me', 'fresh');
    expect(source.browse).toHaveBeenLastCalledWith('devbox', '/home/me/fresh');
    expect(pathInput().value).toBe('/home/me/fresh');
    expect(byTestId(NAME_INPUT)).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
  });

  it('shows a host refusal and keeps the name field open', async () => {
    await mount(fakeSource(), true);
    await act(async () => byTestId('host-folder-picker-new-folder-btn')?.click());
    await typeInto(NAME_INPUT, 'app');
    await act(async () => byTestId('host-folder-picker-new-folder-create-btn')?.click());
    expect(byTestId('host-folder-picker-error')?.textContent).toContain('/home/me/app already exists');
    expect((byTestId(NAME_INPUT) as HTMLInputElement).value).toBe('app');
    expect(pathInput().value).toBe('/home/me');
  });

  it('creates the folder in a typed path, and nowhere when the host refuses that path', async () => {
    const source = fakeSource();
    await mount(source, true);
    await act(async () => byTestId('host-folder-picker-new-folder-btn')?.click());
    await typePath('/nope');
    await typeInto(NAME_INPUT, 'fresh');
    await press(NAME_INPUT, 'Enter');
    expect(source.createFolder).not.toHaveBeenCalled();
    expect(byTestId('host-folder-picker-error')).not.toBeNull();

    await typePath('/home/me/app');
    await press(NAME_INPUT, 'Enter');
    expect(source.createFolder).toHaveBeenCalledWith('devbox', '/home/me/app', 'fresh');
  });

  it('does not create while a browse is still loading', async () => {
    const base = fakeSource();
    const source = fakeSource({
      browse: vi.fn((hostId: string, path?: string) =>
        path === '/home/me/app' ? new Promise<FolderListing>(() => undefined) : base.browse(hostId, path)
      ),
    });
    await mount(source, true);
    await act(async () => byTestId('host-folder-picker-new-folder-btn')?.click());
    await typeInto(NAME_INPUT, 'fresh');
    await act(async () => allByTestId('host-folder-picker-entry')[0]?.click());
    await press(NAME_INPUT, 'Enter');
    expect(source.createFolder).not.toHaveBeenCalled();
  });

  it('holds navigation while a create is in flight', async () => {
    let finish: (created: { path: string }) => void = () => undefined;
    const source = fakeSource({
      createFolder: vi.fn(() => new Promise<{ path: string }>(resolve => (finish = resolve))),
    });
    const { onPick } = await mount(source, true);
    await act(async () => byTestId('host-folder-picker-new-folder-btn')?.click());
    await typeInto(NAME_INPUT, 'fresh');
    await press(NAME_INPUT, 'Enter');
    expect(pathInput().disabled).toBe(true);
    await act(async () => allByTestId('host-folder-picker-recent-item')[0].click());
    expect(onPick).not.toHaveBeenCalled();
    expect((byTestId('host-folder-picker-go-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((byTestId('host-folder-picker-up-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((byTestId('host-folder-picker-choose-btn') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => finish({ path: '/home/me/fresh' }));
    await flush();
    expect(pathInput().value).toBe('/home/me/fresh');
    expect(pathInput().disabled).toBe(false);
  });

  it.each(['a/b', '..', '.', 'a\\b', '   ', '\u00e9'.repeat(128)])(
    'refuses the name %j without asking the host',
    async name => {
      const source = fakeSource();
      await mount(source, true);
      await act(async () => byTestId('host-folder-picker-new-folder-btn')?.click());
      await typeInto(NAME_INPUT, name);
      await press(NAME_INPUT, 'Enter');
      expect(byTestId('host-folder-picker-error')).not.toBeNull();
      expect(source.createFolder).not.toHaveBeenCalled();
    }
  );

  it('closes the name field on Escape without closing the picker', async () => {
    const { onClose } = await mount(fakeSource(), true);
    await act(async () => byTestId('host-folder-picker-new-folder-btn')?.click());
    await press(NAME_INPUT, 'Escape');
    expect(byTestId(NAME_INPUT)).toBeNull();
    expect(byTestId('host-folder-picker')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('picks a recent folder in one click', async () => {
    const { onPick } = await mount(fakeSource());
    await act(async () => allByTestId('host-folder-picker-recent-item')[0].click());
    expect(onPick).toHaveBeenCalledWith('/srv/api');
  });

  it('shows a browse failure and keeps working without the recent list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mount(
      fakeSource({
        browse: vi.fn(async () => {
          throw new Error('Permission denied');
        }),
        recent: vi.fn(async () => {
          throw new Error('offline');
        }),
      })
    );
    expect(byTestId('host-folder-picker-error')?.textContent).toContain('Permission denied');
    expect(byTestId('host-folder-picker-choose-btn')?.hasAttribute('disabled')).toBe(true);
    expect(allByTestId('host-folder-picker-recent-item')).toHaveLength(0);
    warn.mockRestore();
  });

  it('cancels', async () => {
    const { onClose } = await mount(fakeSource());
    await act(async () => byTestId('host-folder-picker-cancel-btn')?.click());
    expect(onClose).toHaveBeenCalled();
  });
});
