// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSelection } from '@shared/account';
import type { BobApi, BobResult } from '@shared/bob';
import { BobMain } from './BobPlace';

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock('../platform', () => ({
  get isMac() {
    return platform.mac;
  },
  isWindows: false,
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

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
const PERSONAL = { id: 'u1', name: 'Personal', personal: true, credits: 100 };

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  window.localStorage.clear();
  platform.mac = true;
  const selection: AccountSelection = { accounts: [PERSONAL], selected: PERSONAL, droppedOrganizationId: null };
  (window as unknown as { b4m: unknown }).b4m = {
    account: { getSelection: async () => selection, onSelectionChanged: () => () => {} },
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => {});
const pastCoveragePause = () => act(async () => new Promise(resolve => setTimeout(resolve, 450)));

function fakeApi(signedIn: boolean, start?: BobApi['start']) {
  const usesImportedCookies = vi.fn(async () => ({ ok: true as const, signedIn }));
  const api = {
    cookies: {
      state: vi.fn(async () => ({ ok: false, kind: 'failed', error: 'none' })),
      usesImportedCookies,
    },
    availability: vi.fn(async () => 'available' as const),
    start: vi.fn<BobApi['start']>(start ?? (async () => ({ ok: true, runId: RUN_ID }))),
    read: vi.fn(async () => ({ ok: false, kind: 'failed', error: 'not here' })),
    quota: vi.fn(async () => ({ ok: true, quota: { limit: 10, left: 7, nextSlotAt: null } })),
    watch: vi.fn(async () => ({ ok: true })),
    unwatch: vi.fn(async () => {}),
    panels: vi.fn(async () => ({ ok: true, panels: [] })),
    readers: vi.fn(async () => ({ ok: true, readers: [] })),
    classify: vi.fn(async () => ({ ok: true, suggestion: null })),
    onRunChanged: vi.fn(() => () => {}),
    onComparisonChanged: vi.fn(() => () => {}),
    compareCandidates: vi.fn(async () => ({ ok: true, candidates: [] })),
    history: vi.fn(async () => ({ ok: true, page: { rows: [], cursor: null } })),
  } as unknown as BobApi;
  return { api, usesImportedCookies };
}

async function mount(api: BobApi) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <BobMain api={api} accountKey="a" />
      </CssVarsProvider>
    )
  );
}

async function typeUrl(value: string) {
  const input = byTestId('bob-url-input') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('the Read signed in switch', () => {
  it('shows on macOS for a site Bob has imported cookies for, and starts a signed-in read', async () => {
    let finish: (result: BobResult<{ runId: string }>) => void = () => {};
    const { api, usesImportedCookies } = fakeApi(true, () => new Promise(resolve => (finish = resolve)));
    await mount(api);
    await typeUrl('mail.example.com');
    await pastCoveragePause();
    expect(usesImportedCookies).toHaveBeenCalledWith({ url: 'mail.example.com' });
    expect(byTestId('bob-signed-in-switch')?.textContent).toContain('Read signed in');

    await act(async () => byTestId('bob-signed-in-switch-input')?.click());
    await act(async () => byTestId('bob-start-btn')?.click());
    await flush();
    expect(api.start).toHaveBeenCalledExactlyOnceWith({
      url: 'mail.example.com',
      packId: 'consumer-app-v1',
      packSource: 'default',
      signedIn: true,
    });
    expect(byTestId('bob-capturing')?.textContent).toBe('Capturing pages...');
    await act(async () => finish({ ok: false, kind: 'refused', error: 'You did not allow it.' }));
    expect(byTestId('bob-capturing')).toBeNull();
    expect(byTestId('bob-start')?.textContent).toContain('You did not allow it.');
  });

  it('starts the same read as today when left off', async () => {
    const { api } = fakeApi(true);
    await mount(api);
    await typeUrl('mail.example.com');
    await pastCoveragePause();
    expect(byTestId('bob-signed-in-switch')).not.toBeNull();
    await act(async () => byTestId('bob-start-btn')?.click());
    await flush();
    expect(api.start).toHaveBeenCalledExactlyOnceWith({
      url: 'mail.example.com',
      packId: 'consumer-app-v1',
      packSource: 'default',
    });
  });

  it('stays hidden for a site the imported cookies do not cover', async () => {
    const { api } = fakeApi(false);
    await mount(api);
    await typeUrl('acme.io');
    await pastCoveragePause();
    expect(byTestId('bob-signed-in-switch')).toBeNull();
  });

  it('asks again after an import on the same form, and shows the switch', async () => {
    const { api, usesImportedCookies } = fakeApi(false);
    const cookies = api.cookies as unknown as Record<string, unknown>;
    cookies.state = vi.fn(async () => ({
      ok: true,
      state: { supported: true, unsupported: '', sites: [] },
    }));
    cookies.profiles = vi.fn(async () => ({ ok: true, profiles: [{ dir: 'Default', name: 'Me', primary: true }] }));
    cookies.hosts = vi.fn(async () => ({ ok: true, hosts: [{ host: 'mail.example.com', cookies: 3 }] }));
    cookies.importSites = vi.fn(async () => ({
      ok: true,
      state: { supported: true, unsupported: '', sites: [{ host: 'mail.example.com', cookies: 3, profile: 'Me' }] },
      imported: [{ host: 'mail.example.com', cookies: 3 }],
      skipped: [],
    }));
    await mount(api);
    await typeUrl('mail.example.com');
    await pastCoveragePause();
    expect(byTestId('bob-signed-in-switch')).toBeNull();

    usesImportedCookies.mockResolvedValue({ ok: true, signedIn: true });
    await act(async () => byTestId('bob-import-cookies')?.click());
    await act(async () => byTestId('bob-cookies-confirm')?.click());
    await pastCoveragePause();
    expect(usesImportedCookies).toHaveBeenCalledTimes(2);
    expect(byTestId('bob-signed-in-switch')).not.toBeNull();
  });

  it('stays hidden off macOS and never asks main', async () => {
    platform.mac = false;
    const { api, usesImportedCookies } = fakeApi(true);
    await mount(api);
    await typeUrl('mail.example.com');
    await pastCoveragePause();
    expect(byTestId('bob-signed-in-switch')).toBeNull();
    expect(usesImportedCookies).not.toHaveBeenCalled();
  });
});
