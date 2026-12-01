// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import type { ChatArtifactLibrary, ChatArtifactListQuery, ChatArtifactSummary } from '@shared/chat';
import { ArtifactsMain, ArtifactsSidebar, isArtifactExpandShortcut, type ArtifactsFilter } from './ArtifactsPlace';
import type { ArtifactsApi } from './useArtifactsFeed';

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
let openExternal: ReturnType<typeof vi.fn>;
let signIn: ReturnType<typeof vi.fn>;
let authState: AuthState;

function installBridge(status: AuthState['status'] = 'signed-in') {
  authState = { status, environment: { url: 'https://app.example.test' } } as unknown as AuthState;
  openExternal = vi.fn(async () => undefined);
  signIn = vi.fn(async () => undefined);
  Object.assign(window, {
    b4m: {
      auth: { getState: vi.fn(async () => authState), onStateChanged: vi.fn(() => () => {}), signIn },
      shell: { openExternal },
    },
  });
}

beforeEach(() => installBridge());

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

async function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(<CssVarsProvider>{node}</CssVarsProvider>));
  await flush();
}

async function rerender(node: React.ReactNode) {
  await act(async () => root?.render(<CssVarsProvider>{node}</CssVarsProvider>));
  await flush();
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const flush = () => act(async () => {});
const wait = (ms: number) => act(async () => new Promise(resolve => setTimeout(resolve, ms)));

const summary = (id: string, extra: Partial<ChatArtifactSummary> = {}): ChatArtifactSummary => ({
  id,
  type: 'code',
  title: `Artifact ${id}`,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
  origin: 'web',
  currentVersion: 2,
  ...extra,
});

const page = (ids: string[], extra: Partial<ChatArtifactLibrary> = {}): ChatArtifactLibrary => ({
  artifacts: ids.map(id => summary(id)),
  total: ids.length,
  hasMore: false,
  ...extra,
});

function fakeApi(pages: ChatArtifactLibrary[] = [page(['a', 'b'])]): ArtifactsApi & {
  listArtifacts: ReturnType<typeof vi.fn<(query?: ChatArtifactListQuery) => Promise<ChatArtifactLibrary>>>;
} {
  const queue = [...pages];
  return {
    listArtifacts: vi.fn(async () => queue.shift() ?? page([])),
    artifactCounts: vi.fn(async () => ({ all: 3, desktop: 1, web: 2 })),
    readArtifact: vi.fn(async (id: string) => ({
      artifact: { id, type: 'code', title: `Artifact ${id}`, content: `current body of ${id}` },
    })),
    listArtifactVersions: vi.fn(async () => ({
      versions: [
        { version: 2, createdAt: '2026-11-30T00:00:00.000Z' },
        { version: 1, createdAt: '2026-11-01T00:00:00.000Z' },
      ],
    })),
    readArtifactVersion: vi.fn(async (_id: string, version: number) => ({
      version: { version, content: `old body v${version}`, createdAt: '2026-11-01T00:00:00.000Z' },
    })),
    publishArtifact: vi.fn(),
    readArtifactPublishState: vi.fn(async () => null),
    onArtifactPublishProgress: vi.fn(() => () => {}),
  };
}

const ALL: ArtifactsFilter = { origin: 'all', type: null };

function main(api: ArtifactsApi, overrides: Partial<React.ComponentProps<typeof ArtifactsMain>> = {}) {
  return (
    <ArtifactsMain
      auth={authState}
      filter={ALL}
      accountKey="acct"
      reload={0}
      onRefresh={() => {}}
      api={api}
      onOpenInChat={() => {}}
      {...overrides}
    />
  );
}

async function clickCard(index: number, kind: 'click' | 'dblclick' = 'click') {
  const card = all('artifacts-place-card')[index];
  await act(async () => {
    if (kind === 'click') card.click();
    else card.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
  await flush();
}

async function press(init: KeyboardEventInit) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });
}

describe('ArtifactsMain', () => {
  it('renders a page of cards and appends the next page on Load more', async () => {
    const api = fakeApi([page(['a', 'b'], { total: 3, hasMore: true }), page(['c'], { total: 3, hasMore: false })]);
    await mount(main(api));

    expect(all('artifacts-place-card').map(card => card.dataset.artifactId)).toEqual(['a', 'b']);
    expect(api.listArtifacts).toHaveBeenCalledWith({ offset: 0, limit: 50, sortBy: 'updatedAt', sortOrder: 'desc' });
    expect(byTestId('artifacts-place-load-more-btn')?.textContent).toBe('Load more (1 left)');

    await act(async () => byTestId('artifacts-place-load-more-btn')?.click());
    await flush();

    expect(api.listArtifacts).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 }));
    expect(all('artifacts-place-card').map(card => card.dataset.artifactId)).toEqual(['a', 'b', 'c']);
    expect(byTestId('artifacts-place-load-more-btn')).toBeNull();
  });

  it('shows each card with its type and origin tags', async () => {
    const api = fakeApi([{ artifacts: [summary('a', { origin: 'desktop', type: 'svg' })], total: 1, hasMore: false }]);
    await mount(main(api));

    expect(byTestId('artifacts-place-card-type')?.textContent).toBe('SVG');
    expect(byTestId('artifacts-place-card-origin')?.textContent).toBe('Desktop');
  });

  it('refetches from offset 0 with the debounced search', async () => {
    const api = fakeApi([page(['a']), page(['b'])]);
    await mount(main(api));
    const input = byTestId('artifacts-place-search-input') as HTMLInputElement;

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'chart');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(api.listArtifacts).toHaveBeenCalledTimes(1);
    await wait(350);

    expect(api.listArtifacts).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0, search: 'chart' }));
    expect(all('artifacts-place-card').map(card => card.dataset.artifactId)).toEqual(['b']);
  });

  it('refetches with the type and origin the sidebar picked', async () => {
    const api = fakeApi([page(['a']), page(['b']), page(['c'])]);
    await mount(main(api));

    await rerender(main(api, { filter: { origin: 'web', type: null } }));
    expect(api.listArtifacts).toHaveBeenLastCalledWith(expect.objectContaining({ origin: 'web', offset: 0 }));

    await rerender(main(api, { filter: { origin: 'desktop', type: 'html' } }));
    expect(api.listArtifacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ origin: 'desktop', type: 'html', offset: 0 })
    );
  });

  it('opens a selected card in the detail pane beside the grid, and Escape closes it', async () => {
    const api = fakeApi();
    await mount(main(api));

    await clickCard(1);

    expect(byTestId('artifacts-place-detail')?.dataset.expanded).toBe('false');
    expect(byTestId('artifacts-place-detail-title')?.textContent).toBe('Artifact b');
    expect(byTestId('artifacts-place-grid')).not.toBeNull();
    expect(byTestId('chat-artifact-source-text')?.textContent).toBe('current body of b');

    await press({ key: 'Escape' });
    expect(byTestId('artifacts-place-detail')).toBeNull();
  });

  it('expands and collapses the detail, with Escape stepping back to the split view on the same card', async () => {
    const api = fakeApi();
    await mount(main(api));
    await clickCard(0);

    await act(async () => byTestId('artifacts-place-expand-btn')?.click());
    expect(byTestId('artifacts-place-detail')?.dataset.expanded).toBe('true');
    expect(getComputedStyle(byTestId('artifacts-place-browse') as HTMLElement).display).toBe('none');

    await act(async () => byTestId('artifacts-place-collapse-btn')?.click());
    expect(byTestId('artifacts-place-detail')?.dataset.expanded).toBe('false');

    await press({ key: 'E', code: 'KeyE', metaKey: true, ctrlKey: true, shiftKey: true });
    // Both modifiers held is neither platform's chord.
    expect(byTestId('artifacts-place-detail')?.dataset.expanded).toBe('false');

    await act(async () => byTestId('artifacts-place-expand-btn')?.click());
    await press({ key: 'Escape' });
    expect(byTestId('artifacts-place-detail')?.dataset.expanded).toBe('false');
    expect(byTestId('artifacts-place-detail-title')?.textContent).toBe('Artifact a');
  });

  it('opens a double-clicked card straight into the expanded view', async () => {
    const api = fakeApi();
    await mount(main(api));

    await clickCard(1, 'dblclick');

    expect(byTestId('artifacts-place-detail')?.dataset.expanded).toBe('true');
    expect(byTestId('artifacts-place-detail-title')?.textContent).toBe('Artifact b');
  });

  it('previews a picked version and goes back to the current body', async () => {
    const api = fakeApi();
    await mount(main(api));
    await clickCard(0);

    expect(byTestId('artifacts-place-version-2-btn')?.textContent).toContain('v2 (current)');
    await act(async () => byTestId('artifacts-place-version-1-btn')?.click());
    await flush();

    expect(api.readArtifactVersion).toHaveBeenCalledWith('a', 1);
    expect(byTestId('chat-artifact-source-text')?.textContent).toBe('old body v1');

    await act(async () => byTestId('artifacts-place-version-2-btn')?.click());
    await flush();
    expect(byTestId('chat-artifact-source-text')?.textContent).toBe('current body of a');
  });

  it('opens the artifact on the web app and keeps Install as app disabled', async () => {
    const api = fakeApi();
    await mount(main(api));
    await clickCard(0);

    await act(async () => byTestId('artifacts-place-open-on-web-btn')?.click());
    expect(openExternal).toHaveBeenCalledWith('https://app.example.test/artifacts/a');
    expect((byTestId('artifacts-place-install-app-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('hands the shown body to Open in chat', async () => {
    const api = fakeApi();
    const onOpenInChat = vi.fn();
    await mount(main(api, { onOpenInChat }));
    await clickCard(0);

    await act(async () => byTestId('artifacts-place-open-in-chat-btn')?.click());

    expect(onOpenInChat).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a', content: 'current body of a' }),
      expect.objectContaining({ id: 'a' })
    );
  });

  it('shows a sign-in state instead of the grid when signed out, and never lists', async () => {
    installBridge('signed-out');
    const api = fakeApi();
    await mount(main(api));

    expect(byTestId('artifacts-place-signed-out')).not.toBeNull();
    expect(byTestId('artifacts-place-grid')).toBeNull();
    expect(api.listArtifacts).not.toHaveBeenCalled();
    await act(async () => byTestId('artifacts-place-sign-in-btn')?.click());
    expect(signIn).toHaveBeenCalled();
  });

  it('shows an error with a retry, and an empty state', async () => {
    const api = fakeApi([{ artifacts: [], total: 0, hasMore: false, error: 'The server answered 500.' }, page([])]);
    await mount(main(api));

    expect(byTestId('artifacts-place-error')?.textContent).toContain('The server answered 500.');
    await act(async () => byTestId('artifacts-place-retry-btn')?.click());
    await flush();
    expect(byTestId('artifacts-place-empty')).not.toBeNull();
  });

  it('offers Load more rather than an empty state when a page filtered to nothing has more behind it', async () => {
    const api = fakeApi([page([], { total: 60, hasMore: true }), page(['w'], { total: 60, hasMore: false })]);
    await mount(main(api, { filter: { origin: 'web', type: null } }));

    expect(byTestId('artifacts-place-no-matches')).toBeNull();
    await act(async () => byTestId('artifacts-place-load-more-btn')?.click());
    await flush();

    expect(api.listArtifacts).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50, origin: 'web' }));
    expect(all('artifacts-place-card').map(card => card.dataset.artifactId)).toEqual(['w']);
  });

  it('reloads from the first page when the account changes', async () => {
    const api = fakeApi([page(['a']), page(['z'])]);
    await mount(main(api));
    await clickCard(0);

    await rerender(main(api, { accountKey: 'other' }));

    expect(api.listArtifacts).toHaveBeenCalledTimes(2);
    expect(all('artifacts-place-card').map(card => card.dataset.artifactId)).toEqual(['z']);
    expect(byTestId('artifacts-place-detail')).toBeNull();
  });
});

describe('ArtifactsSidebar', () => {
  it('shows origin counts and reports the picked origin and type', async () => {
    const onChange = vi.fn();
    await mount(
      <ArtifactsSidebar
        width={240}
        filter={ALL}
        counts={{ all: 214, desktop: 131, web: 83 }}
        onChange={onChange}
        onToggleCollapsed={() => {}}
      />
    );

    expect(byTestId('artifacts-place-origin-all-btn-count')?.textContent).toBe('214');
    expect(byTestId('artifacts-place-origin-web-btn-count')?.textContent).toBe('83');
    expect(byTestId('artifacts-place-origin-all-btn')?.getAttribute('aria-current')).toBe('true');

    await act(async () => byTestId('artifacts-place-origin-desktop-btn')?.click());
    expect(onChange).toHaveBeenLastCalledWith({ origin: 'desktop', type: null });
    await act(async () => byTestId('artifacts-place-type-svg-btn')?.click());
    expect(onChange).toHaveBeenLastCalledWith({ origin: 'all', type: 'svg' });
  });
});

describe('isArtifactExpandShortcut', () => {
  const chord = (init: Partial<KeyboardEvent>) =>
    ({ code: 'KeyE', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, ...init }) as KeyboardEvent;

  it('is Cmd+Shift+E on macOS and Ctrl+Shift+E elsewhere', () => {
    expect(isArtifactExpandShortcut(chord({ metaKey: true }), true)).toBe(true);
    expect(isArtifactExpandShortcut(chord({ ctrlKey: true }), true)).toBe(false);
    expect(isArtifactExpandShortcut(chord({ ctrlKey: true }), false)).toBe(true);
    expect(isArtifactExpandShortcut(chord({ metaKey: true, shiftKey: false }), true)).toBe(false);
  });
});
