// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import type { ChatArtifactSummary } from '@shared/chat';
import type { InstalledAppsSnapshot, InstalledAppSummary } from '@shared/installedApps';
import { ArtifactsMain, DEFAULT_ARTIFACTS_FILTER } from './ArtifactsPlace';
import type { InstalledAppsApi } from './installedApps';
import { InstalledAppsList } from './InstalledAppsList';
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

const auth = { status: 'signed-in', environment: { url: 'https://app.example.test' } } as unknown as AuthState;

beforeEach(() => {
  Object.assign(window, {
    b4m: {
      shell: { openExternal: vi.fn() },
      artifacts: { compile: vi.fn(async () => ({ ok: false, kind: 'compile', message: 'no compiler in tests' })) },
    },
  });
  window.localStorage.setItem('artifacts-place-view', 'list');
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => {});
const click = async (id: string) => {
  const element = byTestId(id);
  if (!element) throw new Error(`no ${id}`);
  await act(async () => element.click());
  await flush();
};

const summary = (type: string): ChatArtifactSummary => ({
  id: 'art-1',
  type,
  title: 'Tip calculator',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
  origin: 'web',
  currentVersion: 2,
});

const app = (extra: Partial<InstalledAppSummary> = {}): InstalledAppSummary => ({
  appId: 'app-one',
  name: 'Tip calculator',
  icon: null,
  state: 'active',
  supported: true,
  runnable: true,
  running: false,
  artifactId: 'art-1',
  artifactVersion: 2,
  grants: [],
  declined: [],
  ...extra,
});

function fakeApps(apps: InstalledAppSummary[] = [], available = true) {
  return {
    list: vi.fn(async () => ({ apps })),
    refresh: vi.fn(async () => ({ apps })),
    available: vi.fn(async () => available),
    install: vi.fn<InstalledAppsApi['install']>(async () => ({ status: 'installed', appId: 'app-one' })),
    open: vi.fn<InstalledAppsApi['open']>(async () => ({ status: 'opened' })),
    uninstall: vi.fn<InstalledAppsApi['uninstall']>(async () => ({ status: 'uninstalled' })),
    onChanged: vi.fn<InstalledAppsApi['onChanged']>(() => () => {}),
  };
}

async function mount(
  appsApi: InstalledAppsApi,
  type = 'html',
  versions: number[] = [],
  contentVersion: number | null = 2,
  title?: string
) {
  const item = { ...summary(type), ...(title === undefined ? {} : { title }) };
  const artifacts = {
    listArtifacts: vi.fn(async () => ({ artifacts: [item], total: 1, hasMore: false })),
    artifactCounts: vi.fn(async () => ({ all: 1, desktop: 0, web: 1 })),
    readArtifact: vi.fn(async () => ({
      artifact: {
        id: item.id,
        type,
        title: item.title,
        content: '<p>Sample</p>',
        ...(contentVersion === null ? {} : { version: contentVersion }),
      },
    })),
    listArtifactVersions: vi.fn(async () => ({
      versions: versions.map(version => ({ version, createdAt: '2026-11-01T00:00:00.000Z' })),
    })),
    readArtifactVersion: vi.fn(async (_id: string, version: number) => ({
      version: { version, content: 'old', createdAt: '2026-11-01T00:00:00.000Z' },
    })),
    readArtifactThumbnail: vi.fn(async () => null),
    onArtifactPublishProgress: vi.fn(() => () => {}),
  } as unknown as ArtifactsApi;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <ArtifactsMain
          auth={auth}
          initialFilter={DEFAULT_ARTIFACTS_FILTER}
          accountKey="acct"
          reload={0}
          onRefresh={() => {}}
          api={artifacts}
          appsApi={appsApi}
          onOpenInChat={() => {}}
          openRequest={item}
        />
      </CssVarsProvider>
    )
  );
  await flush();
}

const openMenu = () => click('artifacts-place-detail-more-btn');

describe('Install as app', () => {
  it('shows the consent step, installs the version on screen, then offers Open', async () => {
    const apps = fakeApps();
    await mount(apps);
    await openMenu();
    await click('artifacts-place-install-app-btn');

    expect(byTestId('install-app-name')?.textContent).toBe('Tip calculator');
    expect(byTestId('install-app-permissions')?.textContent).toContain('cookies do not work');
    expect(apps.install).not.toHaveBeenCalled();

    await click('install-app-confirm-btn');
    expect(apps.install).toHaveBeenCalledWith({ artifactId: 'art-1', artifactVersion: 2 });
    await click('install-app-open-btn');
    expect(apps.open).toHaveBeenCalledWith('app-one');
    expect(byTestId('install-app-dialog')).toBeNull();
  });

  const typeName = async (value: string) => {
    const input = byTestId('install-app-name-input') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('cuts a long title to the name limit and leaves it unsent when unchanged', async () => {
    const apps = fakeApps();
    await mount(apps, 'html', [], 2, 'a'.repeat(120));
    await openMenu();
    await click('artifacts-place-install-app-btn');

    expect((byTestId('install-app-name-input') as HTMLInputElement).value).toBe('a'.repeat(80));
    await click('install-app-confirm-btn');
    expect(apps.install).toHaveBeenCalledWith({ artifactId: 'art-1', artifactVersion: 2 });
  });

  it('cuts a pasted name to the limit without splitting an emoji', async () => {
    await mount(fakeApps());
    await openMenu();
    await click('artifacts-place-install-app-btn');

    await typeName(`${'a'.repeat(79)}\u{1F680}b`);
    expect((byTestId('install-app-name-input') as HTMLInputElement).value).toBe('a'.repeat(79));
  });

  it('does not install a name changed to blank', async () => {
    await mount(fakeApps());
    await openMenu();
    await click('artifacts-place-install-app-btn');
    await typeName('   ');
    expect((byTestId('install-app-confirm-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends a changed name and chosen icon', async () => {
    const apps = fakeApps();
    await mount(apps);
    await openMenu();
    await click('artifacts-place-install-app-btn');

    await typeName('Tips');
    await click('install-app-icon-1-btn');
    expect(byTestId('install-app-name')?.textContent).toBe('Tips');

    await click('install-app-confirm-btn');
    expect(apps.install).toHaveBeenCalledWith({
      artifactId: 'art-1',
      artifactVersion: 2,
      name: 'Tips',
      icon: '\u{1F680}',
    });
  });

  it('keeps the dialog open with the server sentence when refused', async () => {
    const apps = fakeApps();
    apps.install.mockResolvedValueOnce({
      status: 'failed',
      reason: 'forbidden',
      detail: 'Installed apps are turned off',
    });
    await mount(apps);
    await openMenu();
    await click('artifacts-place-install-app-btn');
    await click('install-app-confirm-btn');

    expect(byTestId('install-app-error')?.textContent).toBe('Installed apps are turned off');
    expect(byTestId('install-app-confirm-btn')).not.toBeNull();
  });

  it.each([
    ['another artifact type', 'svg', true],
    ['installs turned off', 'html', false],
  ])('is not offered for %s', async (_label, type, available) => {
    await mount(fakeApps([], available), type);
    await openMenu();
    expect(byTestId('artifacts-place-install-app-btn')).toBeNull();
  });

  it.each([
    ['offered when only the server allows this artifact', false, true],
    ['not offered when the server refuses this artifact', true, false],
  ])('is %s, whatever the platform setting says', async (_label, platform, artifact) => {
    const apps = fakeApps();
    apps.available.mockImplementation((async (id?: string) => (id === undefined ? platform : artifact)) as never);
    await mount(apps);
    await openMenu();
    expect(apps.available).toHaveBeenCalledWith('art-1');
    expect(byTestId('artifacts-place-install-app-btn') !== null).toBe(artifact);
  });

  it('offers Open app instead for an installed artifact', async () => {
    const apps = fakeApps([app()]);
    await mount(apps);
    await openMenu();
    expect(byTestId('artifacts-place-install-app-btn')).toBeNull();
    await click('artifacts-place-open-app-btn');
    expect(apps.open).toHaveBeenCalledWith('app-one');
  });
});

describe('the version installed', () => {
  it('pins the preview body version even when the list metadata is older', async () => {
    const apps = fakeApps();
    await mount(apps, 'html', [3, 2], 3);
    await openMenu();
    await click('artifacts-place-install-app-btn');
    expect(byTestId('install-app-dialog')?.textContent).toContain('Version 3');
    await click('install-app-confirm-btn');
    expect(apps.install).toHaveBeenCalledWith({ artifactId: 'art-1', artifactVersion: 3 });
  });

  it('does not offer consent when the preview body has no version', async () => {
    const apps = fakeApps();
    await mount(apps, 'html', [2, 1], null);
    await openMenu();
    expect(byTestId('artifacts-place-install-app-btn')?.getAttribute('aria-disabled')).toBe('true');
    expect(byTestId('install-app-dialog')).toBeNull();
  });

  it.each(['html', 'react'])('offers a %s artifact and installs an older version when one is picked', async type => {
    const apps = fakeApps();
    await mount(apps, type, [2, 1]);
    await click('artifacts-place-version-1-btn');
    await openMenu();
    await click('artifacts-place-install-app-btn');
    expect(byTestId('install-app-dialog')?.textContent).toContain('Version 1');
    await click('install-app-confirm-btn');
    expect(apps.install).toHaveBeenCalledWith({ artifactId: 'art-1', artifactVersion: 1 });
  });
});

describe('failures', () => {
  it('reports a rejected install in the dialog', async () => {
    const apps = fakeApps();
    apps.install.mockRejectedValueOnce(new Error('ipc'));
    await mount(apps);
    await openMenu();
    await click('artifacts-place-install-app-btn');
    await click('install-app-confirm-btn');
    expect(byTestId('install-app-error')?.textContent).toContain('Try again later');
  });

  it('keeps the uninstall dialog open and says why', async () => {
    const apps = fakeApps([app()]);
    apps.uninstall.mockResolvedValueOnce({ status: 'failed', reason: 'offline' });
    await mount(apps);
    await click('artifacts-place-section-installed-btn');
    await click('installed-app-app-one-uninstall-btn');
    await click('uninstall-app-confirm-btn');
    expect(byTestId('uninstall-app-error')?.textContent).toContain('offline');
  });

  it('says why Open app in the pane did not open', async () => {
    const apps = fakeApps([app()]);
    apps.open.mockRejectedValueOnce(new Error('ipc'));
    await mount(apps);
    await openMenu();
    await click('artifacts-place-open-app-btn');
    expect(document.body.textContent).toContain('Could not open the app.');
  });
});

describe('Installed list', () => {
  it('keeps a pushed list update when an older refresh response arrives', async () => {
    const apps = fakeApps();
    let resolveRefresh: (snapshot: InstalledAppsSnapshot) => void = () => {};
    const refresh = new Promise<InstalledAppsSnapshot>(resolve => {
      resolveRefresh = resolve;
    });
    apps.refresh.mockReturnValueOnce(refresh);
    await mount(apps);
    const listener = apps.onChanged.mock.calls[0]?.[0];
    if (!listener) throw new Error('No installed apps listener');
    await act(async () => listener({ apps: [app()] }));
    await act(async () => resolveRefresh({ apps: [] }));

    await click('artifacts-place-section-installed-btn');
    expect(byTestId('installed-apps-list')?.textContent).toContain('Tip calculator');
  });

  const show = () => click('artifacts-place-section-installed-btn');

  it('is not offered when installs are off and nothing is installed', async () => {
    await mount(fakeApps([app({ state: 'revoked' })], false));
    expect(byTestId('artifacts-place-section-toggle')).toBeNull();
  });

  it('stays reachable with installs off while something is installed', async () => {
    await mount(fakeApps([app({ state: 'disabled', runnable: false })], false));
    await show();
    expect(byTestId('installed-app-app-one-status')?.textContent).toBe('Turned off');
    expect(byTestId('installed-app-app-one-open-btn')?.hasAttribute('disabled')).toBe(true);
    expect(byTestId('installed-app-app-one-uninstall-btn')).not.toBeNull();
  });

  it('opens an app, shows why one did not open, and lists its permissions', async () => {
    const apps = fakeApps([app({ grants: ['notifications'], declined: ['tray'] })]);
    apps.open.mockResolvedValueOnce({ status: 'refused', refusal: { reason: 'offline' } });
    await mount(apps);
    await show();
    expect(byTestId('artifacts-place-detail')).toBeNull();
    expect(byTestId('artifacts-place-toolbar')).toBeNull();

    await click('installed-app-app-one-open-btn');
    expect(byTestId('installed-app-app-one-error')?.textContent).toContain('offline');
    await click('installed-app-app-one-permissions-btn');
    expect(byTestId('installed-app-app-one-permissions')?.textContent).toBe(
      'Allowed: NotificationsDeclined: Menu bar icon'
    );
  });

  it('uninstalls only after confirming', async () => {
    const apps = fakeApps([app()]);
    await mount(apps);
    await show();
    await click('installed-app-app-one-uninstall-btn');
    expect(apps.uninstall).not.toHaveBeenCalled();
    await click('uninstall-app-confirm-btn');
    expect(apps.uninstall).toHaveBeenCalledWith('app-one');
    expect(byTestId('uninstall-app-dialog')).toBeNull();
  });
});

describe('the installed app icon', () => {
  it('shows the chosen emoji in the list', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() =>
      root?.render(
        <CssVarsProvider>
          <InstalledAppsList apps={[app({ icon: '\u{1F680}' })]} api={fakeApps()} />
        </CssVarsProvider>
      )
    );
    expect(byTestId('installed-app-app-one')?.textContent).toContain('\u{1F680}');
  });
});
