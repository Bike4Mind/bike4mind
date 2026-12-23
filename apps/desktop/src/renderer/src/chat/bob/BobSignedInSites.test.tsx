// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BobCookiesApi } from '@shared/bob';
import type { CookieImportState } from '@shared/browserCookies';
import { BobSignedInSites, bobCookieJar } from './BobSignedInSites';

const platform = vi.hoisted(() => ({ mac: true, signedInReadsEnabled: true }));
vi.mock('../platform', () => ({
  get isMac() {
    return platform.mac;
  },
  isWindows: false,
}));
vi.mock('@shared/signedInReads', () => ({
  get SIGNED_IN_READS_ENABLED() {
    return platform.signedInReadsEnabled;
  },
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

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  platform.mac = true;
  platform.signedInReadsEnabled = true;
});

async function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(<CssVarsProvider>{node}</CssVarsProvider>));
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const jarState = (sites: CookieImportState['sites'] = [], extra: Partial<CookieImportState> = {}) => ({
  supported: true,
  unsupported: '',
  sites,
  ...extra,
});

function fakeCookies(overrides: Partial<BobCookiesApi> = {}): BobCookiesApi {
  return {
    state: vi.fn(async () => ({ ok: true as const, state: jarState() })),
    profiles: vi.fn(async () => ({ ok: true as const, profiles: [{ dir: 'Default', name: 'Me', primary: true }] })),
    hosts: vi.fn(async () => ({ ok: true as const, hosts: [{ host: 'acme.io', cookies: 3 }] })),
    importSites: vi.fn(async () => ({
      ok: true as const,
      state: jarState([{ host: 'acme.io', cookies: 3, profile: 'Me' }]),
      imported: [{ host: 'acme.io', cookies: 3 }],
      skipped: [],
    })),
    forget: vi.fn(async () => ({ ok: true as const, state: jarState() })),
    clear: vi.fn(async () => ({ ok: true as const, state: jarState() })),
    usesImportedCookies: vi.fn(async () => ({ ok: true as const, signedIn: false })),
    ...overrides,
  };
}

describe('BobSignedInSites', () => {
  it('offers the import on macOS and imports into Bob after the chooser', async () => {
    const cookies = fakeCookies();
    await mount(<BobSignedInSites cookies={cookies} />);
    expect(byTestId('bob-manage-sites')).toBeNull();
    await act(async () => byTestId('bob-import-cookies')?.click());
    expect(byTestId('bob-cookies-dialog')).not.toBeNull();
    expect(cookies.hosts).toHaveBeenCalledWith({ profileDir: 'Default' });
    await act(async () => byTestId('bob-cookies-confirm')?.click());
    expect(cookies.importSites).toHaveBeenCalledWith({ profileDir: 'Default', hosts: ['acme.io'] });
    expect(byTestId('bob-cookies-imported')?.textContent).toContain('Imported 3 cookies for 1 site');
    expect(byTestId('bob-signed-in-count')?.textContent).toBe('Signed in on 1 site');
    expect(byTestId('bob-manage-sites')).not.toBeNull();
  });

  it('shows the importer message when an import is refused', async () => {
    const cookies = fakeCookies({
      importSites: vi.fn(async () => ({ ok: false as const, kind: 'failed' as const, error: 'Keychain said no.' })),
    });
    await mount(<BobSignedInSites cookies={cookies} />);
    await act(async () => byTestId('bob-import-cookies')?.click());
    await act(async () => byTestId('bob-cookies-confirm')?.click());
    expect(byTestId('bob-cookies-failed')?.textContent).toBe('Keychain said no.');
  });

  it('lists imported sites and forgets one', async () => {
    const cookies = fakeCookies({
      state: vi.fn(async () => ({
        ok: true as const,
        state: jarState([{ host: 'acme.io', cookies: 2, profile: 'Me' }]),
      })),
    });
    await mount(<BobSignedInSites cookies={cookies} />);
    await act(async () => byTestId('bob-manage-sites')?.click());
    expect(byTestId('bob-sites-dialog')?.textContent).toContain('acme.io');
    await act(async () => byTestId('bob-forget-acme.io')?.click());
    expect(cookies.forget).toHaveBeenCalledWith({ host: 'acme.io' });
    expect(byTestId('bob-manage-sites')).toBeNull();
  });

  it('says why when Chrome is missing instead of offering the import', async () => {
    const cookies = fakeCookies({
      state: vi.fn(async () => ({
        ok: true as const,
        state: jarState([], { supported: false, unsupported: 'No Chrome.' }),
      })),
    });
    await mount(<BobSignedInSites cookies={cookies} />);
    expect(byTestId('bob-import-cookies')).toBeNull();
    expect(byTestId('bob-import-unsupported')?.textContent).toBe('No Chrome.');
  });

  it('shows nothing off macOS and never asks main', async () => {
    platform.mac = false;
    const cookies = fakeCookies();
    await mount(<BobSignedInSites cookies={cookies} />);
    expect(byTestId('bob-signed-in')).toBeNull();
    expect(cookies.state).not.toHaveBeenCalled();
  });

  it('does not render or fetch cookie state while signed-in reads are disabled', async () => {
    platform.signedInReadsEnabled = false;
    const cookies = fakeCookies();
    await mount(<BobSignedInSites cookies={cookies} />);
    expect(byTestId('bob-signed-in')).toBeNull();
    expect(cookies.state).not.toHaveBeenCalled();
  });
});

describe('bobCookieJar', () => {
  it('throws a failed forget so the dialog shows its error', async () => {
    const onState = vi.fn();
    const jar = bobCookieJar(
      fakeCookies({ forget: vi.fn(async () => ({ ok: false as const, kind: 'failed' as const, error: 'nope' })) }),
      onState
    );
    await expect(jar.forget('acme.io')).rejects.toThrow('nope');
    expect(onState).not.toHaveBeenCalled();
  });
});
