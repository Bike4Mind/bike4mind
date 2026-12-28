// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { AuthState } from '@shared/auth';
import { initialUpdateState } from '@shared/update';
import type { LaunchRequest } from '../chat/rail/launchPlace';
import type { RailAccountContext } from '../chat/rail/PlaceRail';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeUpdateCheckRequest } from '../chat/UpdateCheckStatus';
import { Home } from './Home';
import { setLocalChatActive } from './localChatMode';

const navigate = vi.hoisted(() => vi.fn());
const shellLaunches = vi.hoisted((): unknown[] => []);

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate, useRouterState: () => false }));

// The real shell pulls in the whole chat stack; what matters here is whether Home keeps it
// mounted, which a draft held in its own state shows directly.
vi.mock('../chat/ChatShell', () => ({
  ChatShell: ({ account, launch }: { account?: (context: RailAccountContext) => ReactNode; launch?: unknown }) => {
    shellLaunches.push(launch);
    const [draft, setDraft] = useState('');
    return (
      <>
        <textarea data-testid="composer-input" value={draft} onChange={event => setDraft(event.target.value)} />
        {account?.({ status: null, onOpenCustomize: () => {}, onOpenModels: () => {} })}
      </>
    );
  },
}));
// The signed-in menu has its own tests; the local one is what these drive.
vi.mock('../auth/RailAccount', async importOriginal => ({
  ...(await importOriginal<typeof import('../auth/RailAccount')>()),
  SignedInRailAccount: () => null,
}));
vi.mock('../chat/AppNotices', () => ({ AppNotices: () => null }));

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

const base: AuthState = {
  status: 'signed-in',
  environment: { preset: 'hosted', label: 'Production', url: 'https://example.invalid' },
  hostedAvailable: true,
  storage: 'available',
  busy: 'idle',
  user: { id: 'u1' },
};

const expired: AuthState = {
  ...base,
  status: 'signed-out',
  reauthRequired: true,
  error: { message: 'Your session expired. Sign in again to continue.', remedy: 'retry-sign-in' },
};

let root: Root | null = null;
let host: HTMLElement | null = null;
let push: (state: AuthState) => void = () => {};
const signIn = vi.fn(async () => {});
const checkForUpdates = vi.fn(async () => {});

beforeEach(() => {
  navigate.mockClear();
  checkForUpdates.mockClear();
  shellLaunches.length = 0;
  (window as unknown as { b4m: unknown }).b4m = {
    update: {
      getState: async () => initialUpdateState('0.2.36', true),
      onStateChanged: () => () => {},
      check: checkForUpdates,
    },
    auth: {
      getState: async () => base,
      onStateChanged: (listener: (state: AuthState) => void) => {
        push = listener;
        return () => {};
      },
      signIn,
      cancelSignIn: vi.fn(async () => {}),
      openAccountPage: vi.fn(async () => {}),
    },
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  signIn.mockClear();
  setLocalChatActive(false);
});

async function mount(launch?: LaunchRequest): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider>
        <Home launch={launch} />
      </CssVarsProvider>
    );
  });
}

function byTestId(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`);
}

function type(element: HTMLElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('Home when the session expires mid-conversation', () => {
  it('shows one sign-in notice over the conversation and keeps the draft', async () => {
    await mount();
    const composer = byTestId('composer-input') as HTMLTextAreaElement;
    type(composer, 'half-written message');

    act(() => push(expired));

    expect(byTestId('reauth-notice-alert')?.textContent).toContain('Your session expired. Sign in again to continue.');
    expect(document.querySelectorAll('[data-testid="reauth-notice-alert"]')).toHaveLength(1);
    expect(byTestId('composer-input')).toBe(composer);
    expect(composer.value).toBe('half-written message');
    expect(byTestId('auth-signin-btn')).toBeNull();

    act(() => byTestId('reauth-signin-btn')?.click());
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it('shows the device code in a dialog while approval is pending, then drops the notice once signed in', async () => {
    await mount();
    const composer = byTestId('composer-input') as HTMLTextAreaElement;
    type(composer, 'still here');

    act(() =>
      push({
        ...expired,
        status: 'awaiting-approval',
        busy: 'signing-in',
        pending: {
          userCode: 'WDJB-MJHT',
          verificationUri: 'https://example.invalid/activate',
          verificationUriComplete: 'https://example.invalid/activate?code=WDJB-MJHT',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          browserOpened: true,
        },
      })
    );
    expect(byTestId('auth-user-code-text')?.textContent).toBe('WDJB-MJHT');

    act(() => push(base));

    expect(byTestId('reauth-notice-alert')).toBeNull();
    expect(byTestId('composer-input')).toBe(composer);
    expect(composer.value).toBe('still here');
  });

  it('shows the full sign-in card for a plain sign-out', async () => {
    await mount();

    act(() => push({ ...base, status: 'signed-out', user: undefined }));

    expect(byTestId('composer-input')).toBeNull();
    expect(byTestId('auth-signin-btn')).not.toBeNull();
  });
});

it.each(['signed-out', 'unconfigured'] as const)('opens local chat without signing in from %s', async status => {
  await mount();
  act(() => push({ ...base, status, user: undefined }));
  expect(byTestId('composer-input')).toBeNull();
  act(() => byTestId('auth-local-chat-btn')?.click());
  expect(byTestId('composer-input')).not.toBeNull();
  expect(signIn).not.toHaveBeenCalled();
  act(() => byTestId('place-rail-account-btn')?.click());
  act(() => byTestId('local-chat-settings-btn')?.click());
  expect(navigate).toHaveBeenCalledWith({ to: '/settings' });
  act(() => byTestId('place-rail-account-btn')?.click());
  act(() => byTestId('local-chat-signin-btn')?.click());
  expect(byTestId('composer-input')).toBeNull();
  expect(byTestId('auth-local-chat-btn')).not.toBeNull();
});

it('opens About and requests an update check from local chat', async () => {
  await mount();
  act(() => push({ ...base, status: 'signed-out', user: undefined }));
  act(() => byTestId('auth-local-chat-btn')?.click());
  await act(async () => byTestId('rail-update-btn')?.click());

  expect(navigate).toHaveBeenCalledWith({ to: '/settings', search: { section: 'about' } });
  expect(takeUpdateCheckRequest()).toBe(true);
  expect(checkForUpdates).not.toHaveBeenCalled();
});

it('returns to local chat after Home unmounts for Settings and mounts again', async () => {
  await mount();
  act(() => push({ ...base, status: 'signed-out', user: undefined }));
  act(() => byTestId('auth-local-chat-btn')?.click());
  act(() => byTestId('place-rail-account-btn')?.click());
  act(() => byTestId('local-chat-settings-btn')?.click());
  act(() => root?.unmount());
  host?.remove();

  const signedOut: AuthState = { ...base, status: 'signed-out', user: undefined };
  (window as unknown as { b4m: { auth: { getState: () => Promise<AuthState> } } }).b4m.auth.getState = async () =>
    signedOut;
  await mount();
  expect(byTestId('composer-input')).not.toBeNull();
  expect(byTestId('auth-local-chat-btn')).toBeNull();
});

it('shows the sign-in card after signing out of an account that arrived during local chat', async () => {
  await mount();
  act(() => push({ ...base, status: 'signed-out', user: undefined }));
  act(() => byTestId('auth-local-chat-btn')?.click());
  act(() => push(base));
  act(() => push({ ...base, status: 'signed-out', user: undefined }));
  expect(byTestId('auth-local-chat-btn')).not.toBeNull();
  expect(byTestId('composer-input')).toBeNull();
});

it('replaces the local conversation view when an authenticated account becomes active', async () => {
  await mount();
  act(() => push({ ...base, status: 'signed-out', user: undefined }));
  act(() => byTestId('auth-local-chat-btn')?.click());
  const composer = byTestId('composer-input') as HTMLTextAreaElement;
  type(composer, 'device-only draft');
  act(() => push(base));
  expect(byTestId('composer-input')).not.toBe(composer);
  expect((byTestId('composer-input') as HTMLTextAreaElement).value).toBe('');
});

describe("Home opened with a launch request (Settings' rail)", () => {
  it('hands the shell the place it was asked for, then drops it from the URL', async () => {
    await mount({ place: 'code' });

    expect(byTestId('composer-input')).not.toBeNull();
    expect(shellLaunches.at(-1)).toEqual({ place: 'code' });
    expect(navigate).toHaveBeenCalledWith({ to: '/', search: {}, replace: true });
  });

  it('keeps the request for a shell that mounts only once auth resolves', async () => {
    let resolveState: (state: AuthState) => void = () => {};
    (window as unknown as { b4m: { auth: { getState: () => Promise<AuthState> } } }).b4m.auth.getState = () =>
      new Promise(resolve => {
        resolveState = resolve;
      });
    await mount({ screen: 'models' });
    expect(shellLaunches).toEqual([]);
    // The route has already dropped the search by the time auth lands.
    await act(async () => {
      root?.render(
        <CssVarsProvider>
          <Home launch={{}} />
        </CssVarsProvider>
      );
    });

    await act(async () => resolveState(base));

    expect(shellLaunches.at(-1)).toEqual({ screen: 'models' });
  });

  it('does not replay the request in a shell remounted for another account', async () => {
    await mount({ place: 'code' });
    expect(shellLaunches.at(-1)).toEqual({ place: 'code' });

    act(() => push({ ...base, user: { id: 'u2' } }));

    expect(shellLaunches.at(-1)).toBeUndefined();
  });

  it('keeps the request for a local session whose auth resolves after the shell mounts', async () => {
    let resolveState: (state: AuthState) => void = () => {};
    (window as unknown as { b4m: { auth: { getState: () => Promise<AuthState> } } }).b4m.auth.getState = () =>
      new Promise(resolve => {
        resolveState = resolve;
      });
    setLocalChatActive(true);
    await mount({ place: 'artifacts' });
    expect(shellLaunches.at(-1)).toEqual({ place: 'artifacts' });

    await act(async () => resolveState({ ...base, status: 'signed-out', user: undefined }));

    expect(shellLaunches.at(-1)).toEqual({ place: 'artifacts' });
  });

  it('leaves the URL alone without one', async () => {
    await mount();

    expect(navigate).not.toHaveBeenCalled();
  });
});
