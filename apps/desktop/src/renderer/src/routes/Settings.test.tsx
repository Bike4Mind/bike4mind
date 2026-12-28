// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { AuthState } from '@shared/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RailAccountContext } from '../chat/rail/PlaceRail';
import { setLocalChatActive } from './localChatMode';
import { Settings } from './Settings';

const navigate = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ state: null as AuthState | null }));
const settingsMounts = vi.hoisted(() => ({ count: 0 }));
const attention = vi.hoisted(() => ({ value: undefined as string | undefined }));
const accountContext = vi.hoisted(() => ({ current: null as RailAccountContext | null }));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('../auth/useAuthState', () => ({ useAuthState: () => auth.state }));
vi.mock('../chat/CustomizePanel', () => ({ useCustomizeAttention: () => attention.value }));
vi.mock('../chat/useAppUpdate', () => ({ useAppUpdate: () => ({}) }));
vi.mock('../auth/RailAccount', () => {
  const Account = ({ context }: { context: RailAccountContext }) => {
    accountContext.current = context;
    return <span data-testid="rail-account-probe" />;
  };
  return { SignedInRailAccount: Account, LocalRailAccount: Account };
});
vi.mock('../chat/SettingsPanel', () => ({
  SettingsScreen: ({
    onClose,
    showAboutLink,
    search,
  }: {
    onClose: () => void;
    showAboutLink: boolean;
    search: [string, (query: string) => void];
  }) => {
    const [query, setQuery] = search;
    useEffect(() => {
      settingsMounts.count += 1;
    }, []);
    return (
      <>
        <button type="button" onClick={onClose} data-testid="settings-close-btn">
          Back
        </button>
        {showAboutLink && <span data-testid="settings-about-link" />}
        <button type="button" onClick={() => setQuery('sound')} data-testid="settings-search-probe">
          {query}
        </button>
      </>
    );
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom ships no matchMedia, and Joy's colour-scheme provider asks for one on mount.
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

const signedIn: AuthState = {
  status: 'signed-in',
  environment: { preset: 'hosted', label: 'Production', url: 'https://example.invalid' },
  hostedAvailable: true,
  storage: 'available',
  busy: 'idle',
  user: { id: 'u1' },
};
const signedOut: AuthState = { ...signedIn, status: 'signed-out', user: undefined };

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  navigate.mockClear();
  accountContext.current = null;
  attention.value = undefined;
  settingsMounts.count = 0;
  auth.state = signedIn;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  setLocalChatActive(false);
});

function render(section: 'general' | 'about' = 'general'): void {
  act(() =>
    root?.render(
      <CssVarsProvider>
        <Settings section={section} />
      </CssVarsProvider>
    )
  );
}

function mount(): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  render();
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('the Settings route', () => {
  it('keeps the place rail and its account beside the settings, with no place current', () => {
    mount();

    expect(byTestId('place-rail')).not.toBeNull();
    expect(byTestId('rail-account-probe')).not.toBeNull();
    expect(byTestId('settings-close-btn')).not.toBeNull();
    expect(byTestId('settings-about-link')).toBeNull();
    expect(document.querySelector('[data-testid="place-rail"] [aria-current]')).toBeNull();
  });

  it('clears a search when reopening About from the sidebar', async () => {
    mount();
    render('about');
    const search = byTestId('settings-search-probe');
    act(() => search?.click());
    expect(search?.textContent).toBe('sound');

    await act(async () => accountContext.current?.onOpenUpdates?.());

    expect(search?.textContent).toBe('');
    expect(navigate).toHaveBeenCalledWith({ to: '/settings', search: { section: 'about' }, replace: true });
    expect(settingsMounts.count).toBe(1);
  });

  it('leaves Settings for the place a rail icon names', () => {
    mount();

    act(() => byTestId('place-rail-code-btn')?.click());

    expect(navigate).toHaveBeenCalledWith({ to: '/', search: { place: 'code' } });
  });

  it("opens the account menu's shell screens back in the shell", () => {
    mount();

    act(() => accountContext.current?.onOpenModels());
    act(() => accountContext.current?.onOpenCustomize());

    expect(navigate).toHaveBeenNthCalledWith(1, { to: '/', search: { screen: 'models' } });
    expect(navigate).toHaveBeenNthCalledWith(2, { to: '/', search: { screen: 'customize' } });
  });

  it("carries Customize's attention into the account context", () => {
    attention.value = 'Needs attention';
    mount();

    expect(accountContext.current?.customizeAttention).toBe('Needs attention');
  });

  it('still goes back to where the user was from its own back button', () => {
    mount();

    act(() => byTestId('settings-close-btn')?.click());

    expect(navigate).toHaveBeenCalledWith({ to: '/', search: {} });
  });

  it('shows the rail for a local session too', () => {
    auth.state = signedOut;
    setLocalChatActive(true);
    mount();

    expect(byTestId('place-rail')).not.toBeNull();
  });

  it('does not remount the settings when auth resolves and the rail appears', () => {
    auth.state = null;
    mount();
    expect(byTestId('place-rail')).toBeNull();

    auth.state = signedIn;
    render();

    expect(byTestId('place-rail')).not.toBeNull();
    expect(settingsMounts.count).toBe(1);
  });

  it('has no rail signed out, where home is the sign-in card', () => {
    auth.state = signedOut;
    mount();

    expect(byTestId('place-rail')).toBeNull();
    expect(byTestId('settings-close-btn')).not.toBeNull();
    expect(byTestId('settings-about-link')).not.toBeNull();
  });
});
