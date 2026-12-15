// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import type {
  ChatArtifactAccessLevel,
  ChatArtifactFacets,
  ChatArtifactLibrary,
  ChatArtifactListQuery,
  ChatArtifactLive,
  ChatArtifactSummary,
} from '@shared/chat';
import {
  ArtifactsMain,
  ArtifactsSidebar,
  DEFAULT_ARTIFACTS_FILTER,
  isArtifactExpandShortcut,
  type ArtifactsFilter,
} from './ArtifactsPlace';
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
    renameArtifact: vi.fn(async () => ({ ok: true as const })),
    setArtifactAccess: vi.fn(async () => ({ ok: true as const })),
    deleteArtifact: vi.fn(async () => ({ ok: true as const })),
    unpublishArtifact: vi.fn(async () => ({ ok: true as const, unpublished: 1 })),
    downloadArtifact: vi.fn(async () => ({ status: 'saved' as const, path: '/tmp/x.html' })),
    onArtifactPublishProgress: vi.fn(() => () => {}),
  };
}

const ALL: ArtifactsFilter = DEFAULT_ARTIFACTS_FILTER;

const live = (access: ChatArtifactAccessLevel = 'public', extra: Partial<ChatArtifactLive> = {}): ChatArtifactLive => ({
  publicId: 'page-1',
  url: 'https://app.example.test/p/u/user1/a-page',
  visibility: access === 'passphrase' || access === 'domain' ? 'public' : access,
  gateKind: access === 'passphrase' || access === 'domain' ? access : null,
  access,
  viewCount: 128,
  liveCount: 1,
  ...extra,
});
const liveRow = (id: string, access: ChatArtifactAccessLevel = 'public', extra: Partial<ChatArtifactLive> = {}) =>
  summary(id, { live: live(access, extra) });
const rows = (...items: ChatArtifactSummary[]): ChatArtifactLibrary => ({
  artifacts: items,
  total: items.length,
  hasMore: false,
});

function main(api: ArtifactsApi, overrides: Partial<React.ComponentProps<typeof ArtifactsMain>> = {}) {
  return (
    <ArtifactsMain
      auth={authState}
      filter={ALL}
      accountKey="acct"
      reload={0}
      onRefresh={() => {}}
      onClearFilters={() => {}}
      onFacets={() => {}}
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

/** The publish control reads `window.b4m.chat` directly, so a test that opens it hands it the same fake. */
function bridgeChat(api: ArtifactsApi) {
  Object.assign((window as unknown as { b4m: Record<string, unknown> }).b4m, { chat: api });
}

describe('ArtifactsMain', () => {
  it('renders a page of cards and appends the next page on Load more', async () => {
    const api = fakeApi([page(['a', 'b'], { total: 3, hasMore: true }), page(['c'], { total: 3, hasMore: false })]);
    await mount(main(api));

    expect(all('artifacts-place-card').map(card => card.dataset.artifactId)).toEqual(['a', 'b']);
    expect(api.listArtifacts).toHaveBeenCalledWith({
      offset: 0,
      limit: 50,
      sortBy: 'updatedAt',
      sortOrder: 'desc',
      facets: true,
    });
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

    await rerender(main(api, { filter: { ...ALL, origin: 'web' } }));
    expect(api.listArtifacts).toHaveBeenLastCalledWith(expect.objectContaining({ origin: 'web', offset: 0 }));

    await rerender(main(api, { filter: { ...ALL, origin: 'desktop', type: 'html' } }));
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
    // Install as app moved into the pane's More menu.
    await act(async () => byTestId('artifacts-place-detail-more-btn')?.click());
    await flush();
    expect(byTestId('artifacts-place-install-app-btn')?.getAttribute('aria-disabled')).toBe('true');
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

  it('says nothing matches, with a Clear filters button, when a filtered list is empty', async () => {
    const onClearFilters = vi.fn();
    await mount(main(fakeApi([page([])]), { filter: { ...ALL, status: 'live' }, onClearFilters }));

    expect(byTestId('artifacts-place-no-matches')?.textContent).toContain('No live artifacts match these filters.');
    await act(async () => byTestId('artifacts-place-clear-filters-btn')?.click());
    expect(onClearFilters).toHaveBeenCalled();

    await rerender(main(fakeApi([page([])]), { filter: { ...ALL, status: 'notPublished' }, onClearFilters }));
    expect(byTestId('artifacts-place-no-matches')?.textContent).toContain('No artifacts match these filters.');
  });

  it('offers Load more rather than an empty state when a page filtered to nothing has more behind it', async () => {
    const api = fakeApi([page([], { total: 60, hasMore: true }), page(['w'], { total: 60, hasMore: false })]);
    await mount(main(api, { filter: { ...ALL, origin: 'web' } }));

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
    expect(onChange).toHaveBeenLastCalledWith({ ...ALL, origin: 'desktop' });
    await act(async () => byTestId('artifacts-place-type-svg-btn')?.click());
    expect(onChange).toHaveBeenLastCalledWith({ ...ALL, type: 'svg' });
  });
});

const FACETS: ChatArtifactFacets = {
  all: 42,
  live: 16,
  notPublished: 26,
  byAccess: { public: 7, passphrase: 5, organization: 3, private: 0, project: 2, domain: 0 },
};

describe('ArtifactsSidebar status, access and type counts', () => {
  const sidebar = (extra: Partial<React.ComponentProps<typeof ArtifactsSidebar>> = {}) => (
    <ArtifactsSidebar
      width={240}
      filter={ALL}
      counts={{ all: 42, desktop: 18, web: 24, types: { html: 21, react: 9 } }}
      facets={FACETS}
      onChange={() => {}}
      onToggleCollapsed={() => {}}
      {...extra}
    />
  );

  it('shows the facet counts for Status and Access, and counts on the type rows', async () => {
    await mount(sidebar());

    expect(byTestId('artifacts-place-status-all-btn-count')?.textContent).toBe('42');
    expect(byTestId('artifacts-place-status-live-btn-count')?.textContent).toBe('16');
    expect(byTestId('artifacts-place-status-notPublished-btn-count')?.textContent).toBe('26');
    expect(byTestId('artifacts-place-access-passphrase-btn-count')?.textContent).toBe('5');
    expect(byTestId('artifacts-place-access-public-btn-count')?.textContent).toBe('7');
    expect(byTestId('artifacts-place-access-organization-btn-count')?.textContent).toBe('3');
    expect(byTestId('artifacts-place-type-html-btn-count')?.textContent).toBe('21');
    // Domain and project pages count as Live but get no row of their own.
    expect(byTestId('artifacts-place-access-domain-btn')).toBeNull();
    expect(byTestId('artifacts-place-access-project-btn')).toBeNull();
  });

  it('hides an access row with a zero count, unless it is the one applied', async () => {
    await mount(sidebar());
    expect(byTestId('artifacts-place-access-private-btn')).toBeNull();

    await rerender(sidebar({ filter: { ...ALL, access: 'private' } }));
    expect(byTestId('artifacts-place-access-private-btn')?.getAttribute('aria-current')).toBe('true');
  });

  it('leaves counts off until they arrive', async () => {
    await mount(sidebar({ facets: null, counts: null }));

    expect(byTestId('artifacts-place-status-live-btn')).not.toBeNull();
    expect(byTestId('artifacts-place-status-live-btn-count')).toBeNull();
    expect(byTestId('artifacts-place-access-public-btn')).not.toBeNull();
  });

  it('reports the status and access it picked; Not published clears an access', async () => {
    const onChange = vi.fn();
    await mount(sidebar({ onChange, filter: { ...ALL, access: 'public' } }));

    await act(async () => byTestId('artifacts-place-status-live-btn')?.click());
    expect(onChange).toHaveBeenLastCalledWith({ ...ALL, access: 'public', status: 'live' });
    await act(async () => byTestId('artifacts-place-status-notPublished-btn')?.click());
    expect(onChange).toHaveBeenLastCalledWith({ ...ALL, access: null, status: 'notPublished' });
    await act(async () => byTestId('artifacts-place-access-passphrase-btn')?.click());
    expect(onChange).toHaveBeenLastCalledWith({ ...ALL, access: 'passphrase' });
    await act(async () => byTestId('artifacts-place-access-public-btn')?.click());
    expect(onChange).toHaveBeenLastCalledWith({ ...ALL, access: null });
  });
});

describe('live status in the place', () => {
  it('asks for the status and access filters and for facets on the first page only', async () => {
    const api = fakeApi([page(['a'], { total: 80, hasMore: true }), page(['b'])]);
    await mount(main(api, { filter: { ...ALL, status: 'live', access: 'public' } }));

    expect(api.listArtifacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ liveStatus: 'live', access: 'public', facets: true, offset: 0 })
    );

    await act(async () => byTestId('artifacts-place-load-more-btn')!.click());
    expect(api.listArtifacts).toHaveBeenCalledTimes(2);
    expect(api.listArtifacts.mock.calls[1][0]).not.toHaveProperty('facets');
  });

  it("reports the list's facets up to the sidebar", async () => {
    const onFacets = vi.fn();
    await mount(main(fakeApi([{ ...rows(summary('a')), facets: FACETS }]), { onFacets }));

    expect(onFacets).toHaveBeenLastCalledWith(FACETS);
  });

  it('draws a badge for every access level, and Not published for a row with no live page', async () => {
    const levels: ChatArtifactAccessLevel[] = ['public', 'passphrase', 'organization', 'private', 'domain', 'project'];
    const api = fakeApi([rows(...levels.map(level => liveRow(level, level)), summary('none', { live: null }))]);
    await mount(main(api));

    const badges = all('artifacts-place-card-status');
    expect(badges.map(badge => badge.dataset.access)).toEqual([...levels, 'none']);
    expect(badges.map(badge => badge.textContent)).toEqual([
      'Public',
      'Passphrase',
      'Team',
      'Private',
      'Domain',
      'Project',
      'Not published',
    ]);
  });

  it('puts the status badge first in the detail meta line, and the live bar only when live', async () => {
    const api = fakeApi([rows(liveRow('a', 'passphrase', { viewCount: 41 }), summary('b', { live: null }))]);
    await mount(main(api));

    await clickCard(0);
    expect(byTestId('artifacts-place-detail-status')?.textContent).toBe('Passphrase');
    expect(byTestId('artifacts-place-live-bar')).not.toBeNull();
    expect(byTestId('artifacts-place-live-url')?.textContent).toBe('https://app.example.test/p/u/user1/a-page');
    expect(byTestId('artifacts-place-live-help')?.textContent).toBe(
      'Anyone with the passphrase can open this page \u00b7 41 views'
    );
    expect(byTestId('artifacts-place-publish-btn')?.textContent).toBe('Manage access...');

    await clickCard(1);
    expect(byTestId('artifacts-place-detail-status')?.textContent).toBe('Not published');
    expect(byTestId('artifacts-place-live-bar')).toBeNull();
    expect(byTestId('artifacts-place-publish-btn')?.textContent).toBe('Publish...');
  });

  it('copies and opens the live link from the live bar', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    await mount(main(fakeApi([rows(liveRow('a'))])));
    await clickCard(0);

    await act(async () => byTestId('artifacts-place-live-copy-btn')?.click());
    expect(writeText).toHaveBeenCalledWith('https://app.example.test/p/u/user1/a-page');
    expect(byTestId('artifacts-place-toast')?.textContent).toBe('Link copied');

    await act(async () => byTestId('artifacts-place-live-open-btn')?.click());
    expect(openExternal).toHaveBeenCalledWith('https://app.example.test/p/u/user1/a-page');
  });
});

describe('card menu', () => {
  async function openCardMenu(index: number) {
    await act(async () => all('artifacts-place-card-menu-btn')[index].click());
    await wait(50);
  }
  const menuItems = () =>
    [...document.querySelectorAll<HTMLElement>('[data-testid^="artifacts-place-menu-"]')].map(item =>
      item.dataset.testid?.replace('artifacts-place-menu-', '')
    );

  it('offers the live items, Manage access and Unpublish only for a live artifact, in the web order', async () => {
    await mount(main(fakeApi([rows(liveRow('a'))])));
    await openCardMenu(0);

    expect(menuItems()).toEqual([
      'open-in-chat',
      'copy-link',
      'open-live',
      'manage-access',
      'rename',
      'download',
      'unpublish',
      'delete',
    ]);
  });

  it('offers Publish and leaves the live items out for an artifact that is not published', async () => {
    await mount(main(fakeApi([rows(summary('a', { live: null }))])));
    await openCardMenu(0);

    expect(menuItems()).toEqual(['open-in-chat', 'publish', 'rename', 'download', 'delete']);
  });

  it('is reachable by the keyboard: the button is a tab stop with a named label, and the context menu key opens it', async () => {
    await mount(main(fakeApi([rows(liveRow('a'))])));

    const button = all('artifacts-place-card-menu-btn')[0];
    expect(button.getAttribute('aria-label')).toBe('More actions for Artifact a');
    expect(button.tabIndex).toBe(0);

    await act(async () => {
      all('artifacts-place-card')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(byTestId('artifacts-place-card-menu')).not.toBeNull();
  });

  it('copies the live link and opens the live page from the menu', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    await mount(main(fakeApi([rows(liveRow('a'))])));

    await openCardMenu(0);
    await act(async () => byTestId('artifacts-place-menu-copy-link')?.click());
    expect(writeText).toHaveBeenCalledWith('https://app.example.test/p/u/user1/a-page');

    await openCardMenu(0);
    await act(async () => byTestId('artifacts-place-menu-open-live')?.click());
    expect(openExternal).toHaveBeenCalledWith('https://app.example.test/p/u/user1/a-page');
  });

  it('opens the pane with the publish form from Publish...', async () => {
    const api = fakeApi([rows(summary('a', { live: null }))]);
    bridgeChat(api);
    await mount(main(api));

    await openCardMenu(0);
    await act(async () => byTestId('artifacts-place-menu-publish')?.click());
    await flush();

    expect(byTestId('artifacts-place-detail')).not.toBeNull();
    expect(byTestId('artifact-publish-panel')).not.toBeNull();
    expect(byTestId('artifact-publish-confirm-btn')?.textContent).toBe('Publish');
  });

  it('downloads from the menu, and says when the save fails', async () => {
    const api = fakeApi([rows(summary('a'))]);
    vi.mocked(api.downloadArtifact).mockResolvedValueOnce({ status: 'failed', error: 'disk full' });
    await mount(main(api));

    await openCardMenu(0);
    await act(async () => byTestId('artifacts-place-menu-download')?.click());
    await flush();

    expect(api.downloadArtifact).toHaveBeenCalledWith('a');
    expect(byTestId('artifacts-place-toast')?.textContent).toContain('disk full');
    await act(async () => byTestId('artifacts-place-toast-retry-btn')?.click());
    expect(api.downloadArtifact).toHaveBeenCalledTimes(2);
  });
});

describe('delete, unpublish and rename', () => {
  async function chooseFromMenu(item: string, index = 0) {
    await act(async () => all('artifacts-place-card-menu-btn')[index].click());
    await wait(50);
    await act(async () => byTestId(`artifacts-place-menu-${item}`)?.click());
    await flush();
  }

  it('shows the delete checkbox only when live, checked by default, and sends it as unpublish', async () => {
    const api = fakeApi([rows(liveRow('a'))]);
    await mount(main(api));

    await chooseFromMenu('delete');
    const checkbox = byTestId('artifacts-place-delete-unpublish-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    expect(byTestId('artifacts-place-delete-dialog')?.textContent).toContain(
      'Delete "Artifact a"?All 2 versions are removed. Its live page has 128 views.Also take down its live page'
    );

    await act(async () => byTestId('artifacts-place-delete-confirm-btn')?.click());
    await flush();
    expect(api.deleteArtifact).toHaveBeenCalledWith('a', true);
  });

  it('sends unpublish false when the box is cleared', async () => {
    const api = fakeApi([rows(liveRow('a'))]);
    await mount(main(api));

    await chooseFromMenu('delete');
    await act(async () => (byTestId('artifacts-place-delete-unpublish-checkbox') as HTMLInputElement).click());
    await act(async () => byTestId('artifacts-place-delete-confirm-btn')?.click());
    await flush();

    expect(api.deleteArtifact).toHaveBeenCalledWith('a', false);
  });

  it('shows no checkbox for an artifact that is not live, and says it has one version', async () => {
    const api = fakeApi([rows(summary('a', { live: null, currentVersion: 1 }))]);
    await mount(main(api));

    await chooseFromMenu('delete');
    expect(byTestId('artifacts-place-delete-unpublish-checkbox')).toBeNull();
    expect(byTestId('artifacts-place-delete-dialog')?.textContent).toContain('Its only version is removed.');

    await act(async () => byTestId('artifacts-place-delete-confirm-btn')?.click());
    await flush();
    expect(api.deleteArtifact).toHaveBeenCalledWith('a', false);
  });

  it('names every live page when there are several', async () => {
    await mount(main(fakeApi([rows(liveRow('a', 'public', { liveCount: 3, viewCount: 1 }))])));

    await chooseFromMenu('delete');

    expect(byTestId('artifacts-place-delete-dialog')?.textContent).toContain(
      ' It has 3 live pages; the newest has 1 view.Also take down all 3 of its live pages'
    );
  });

  it('keeps the dialog open with the reason when the delete fails, and closes the pane after one that works', async () => {
    const api = fakeApi([rows(liveRow('a')), rows()]);
    vi.mocked(api.deleteArtifact).mockResolvedValueOnce({ ok: false, error: 'The server answered 500.' });
    await mount(main(api));
    await clickCard(0);

    await chooseFromMenu('delete');
    await act(async () => byTestId('artifacts-place-delete-confirm-btn')?.click());
    await flush();
    expect(byTestId('artifacts-place-dialog-error')?.textContent).toBe('The server answered 500.');
    expect(byTestId('artifacts-place-detail')).not.toBeNull();

    await act(async () => byTestId('artifacts-place-delete-confirm-btn')?.click());
    await flush();
    expect(api.deleteArtifact).toHaveBeenCalledTimes(2);
    expect(byTestId('artifacts-place-delete-dialog')).toBeNull();
    expect(byTestId('artifacts-place-detail')).toBeNull();
  });

  it('unpublishes through the bulk bridge call and shows the artifact as not published in place', async () => {
    const api = fakeApi([rows(liveRow('a')), rows(liveRow('a'))]);
    await mount(main(api));
    await clickCard(0);

    await chooseFromMenu('unpublish');
    expect(byTestId('artifacts-place-unpublish-dialog')?.textContent).toContain(
      'Unpublish "Artifact a"?The live link stops working for everyone. The artifact itself stays here.'
    );
    await act(async () => byTestId('artifacts-place-unpublish-confirm-btn')?.click());
    await flush();

    expect(api.unpublishArtifact).toHaveBeenCalledWith('a');
    expect(byTestId('artifacts-place-toast')?.textContent).toBe('Unpublished. The live link no longer works.');
    expect(byTestId('artifacts-place-detail-status')?.textContent).toBe('Not published');
    expect(byTestId('artifacts-place-live-bar')).toBeNull();
  });

  it('keeps the unpublish dialog open with the reason, and the row live, when unpublishing fails', async () => {
    const api = fakeApi([rows(liveRow('a'))]);
    vi.mocked(api.unpublishArtifact).mockResolvedValueOnce({ ok: false, error: 'The server answered 403.' });
    await mount(main(api));
    await clickCard(0);

    await chooseFromMenu('unpublish');
    await act(async () => byTestId('artifacts-place-unpublish-confirm-btn')?.click());
    await flush();

    expect(byTestId('artifacts-place-dialog-error')?.textContent).toBe('The server answered 403.');
    expect(byTestId('artifacts-place-unpublish-dialog')).not.toBeNull();
    expect(byTestId('artifacts-place-live-bar')).not.toBeNull();
  });

  it('keeps the rename dialog open with the reason, and the title unchanged, when renaming fails', async () => {
    const api = fakeApi([rows(summary('a'))]);
    vi.mocked(api.renameArtifact).mockResolvedValueOnce({ ok: false, error: 'The server answered 500.' });
    await mount(main(api));
    await clickCard(0);

    await chooseFromMenu('rename');
    const input = byTestId('artifacts-place-rename-input') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'Better name');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => byTestId('artifacts-place-rename-save-btn')?.click());
    await flush();

    expect(byTestId('artifacts-place-dialog-error')?.textContent).toBe('The server answered 500.');
    expect(byTestId('artifacts-place-rename-dialog')).not.toBeNull();
    expect(byTestId('artifacts-place-detail-title')?.textContent).toBe('Artifact a');
  });

  it('renames with Save disabled until the title is new, and patches the pane', async () => {
    const api = fakeApi([rows(summary('a'))]);
    const onRefresh = vi.fn();
    await mount(main(api, { onRefresh }));
    await clickCard(0);

    await chooseFromMenu('rename');
    const input = byTestId('artifacts-place-rename-input') as HTMLInputElement;
    expect(input.value).toBe('Artifact a');
    const save = byTestId('artifacts-place-rename-save-btn') as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '  Better name ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect((byTestId('artifacts-place-rename-save-btn') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => byTestId('artifacts-place-rename-save-btn')?.click());
    await flush();

    expect(api.renameArtifact).toHaveBeenCalledWith('a', 'Better name');
    expect(onRefresh).toHaveBeenCalled();
    expect(byTestId('artifacts-place-detail-title')?.textContent).toBe('Better name');
    expect(byTestId('artifacts-place-toast')?.textContent).toBe('Renamed');
  });
});

describe('Manage access', () => {
  it('prefills the current rung and changes the live page in place, never publishing again', async () => {
    const api = fakeApi([rows(liveRow('a', 'organization'))]);
    bridgeChat(api);
    await mount(main(api));
    await clickCard(0);

    await act(async () => byTestId('artifacts-place-publish-btn')?.click());
    await flush();
    const group = byTestId('artifact-publish-visibility-group');
    expect((group?.querySelector('input[value="organization"]') as HTMLInputElement).checked).toBe(true);
    expect(byTestId('artifact-publish-confirm-btn')?.textContent).toBe('Save');
    expect(byTestId('artifact-publish-gate-note')).toBeNull();

    await act(async () => (group?.querySelector('input[value="public"]') as HTMLInputElement).click());
    await act(async () => byTestId('artifact-publish-confirm-btn')?.click());
    await flush();

    expect(api.setArtifactAccess).toHaveBeenCalledWith({ publicId: 'page-1', visibility: 'public', clearGate: false });
    expect(api.publishArtifact).not.toHaveBeenCalled();
    expect(byTestId('artifacts-place-detail-status')?.textContent).toBe('Public');
  });

  it('keeps the panel open with the reason, and the page unchanged, when the change fails', async () => {
    const api = fakeApi([rows(liveRow('a', 'organization'))]);
    vi.mocked(api.setArtifactAccess).mockResolvedValueOnce({ ok: false, error: 'The server answered 500.' });
    bridgeChat(api);
    await mount(main(api));
    await clickCard(0);

    await act(async () => byTestId('artifacts-place-publish-btn')?.click());
    await flush();
    const group = byTestId('artifact-publish-visibility-group');
    await act(async () => (group?.querySelector('input[value="public"]') as HTMLInputElement).click());
    await act(async () => byTestId('artifact-publish-confirm-btn')?.click());
    await flush();

    expect(byTestId('artifact-publish-access-error')?.textContent).toBe('The server answered 500.');
    expect(byTestId('artifact-publish-panel')).not.toBeNull();
    expect(byTestId('artifacts-place-detail-status')?.textContent).toBe('Team');
  });

  it('for a passphrase page, selects nothing, keeps Save disabled until one is picked, and offers Change on web', async () => {
    const api = fakeApi([rows(liveRow('a', 'passphrase'))]);
    bridgeChat(api);
    await mount(main(api));
    await clickCard(0);

    await act(async () => byTestId('artifacts-place-publish-btn')?.click());
    await flush();

    expect(byTestId('artifact-publish-gate-note')?.textContent).toBe(
      'This page has a passphrase. You can change the passphrase on the web. Picking an option here replaces it.'
    );
    const group = byTestId('artifact-publish-visibility-group');
    expect([...(group?.querySelectorAll('input') ?? [])].some(input => (input as HTMLInputElement).checked)).toBe(
      false
    );
    expect((byTestId('artifact-publish-confirm-btn') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => (group?.querySelector('input[value="private"]') as HTMLInputElement).click());
    expect((byTestId('artifact-publish-confirm-btn') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => byTestId('artifact-publish-change-on-web-btn')?.click());
    expect(openExternal).toHaveBeenCalledWith('https://app.example.test/artifacts/a');

    await act(async () => byTestId('artifact-publish-confirm-btn')?.click());
    await flush();
    expect(api.setArtifactAccess).toHaveBeenCalledWith({ publicId: 'page-1', visibility: 'private', clearGate: true });
    expect(byTestId('artifacts-place-detail-status')?.textContent).toBe('Private');
  });

  it('keeps Publish, Delete and Unpublish disabled while the list is re-reading the live state', async () => {
    let finish: (library: ChatArtifactLibrary) => void = () => {};
    const api = fakeApi([rows(liveRow('a'))]);
    await mount(main(api));
    await clickCard(0);
    vi.mocked(api.listArtifacts).mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));

    await rerender(main(api, { reload: 1 }));
    expect((byTestId('artifacts-place-publish-btn') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => byTestId('artifacts-place-detail-more-btn')?.click());
    await flush();
    expect(byTestId('artifacts-place-menu-delete')?.getAttribute('aria-disabled')).toBe('true');
    expect(byTestId('artifacts-place-menu-unpublish')?.getAttribute('aria-disabled')).toBe('true');

    await act(async () => finish(rows(liveRow('a'))));
    await flush();
    expect((byTestId('artifacts-place-publish-btn') as HTMLButtonElement).disabled).toBe(false);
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
