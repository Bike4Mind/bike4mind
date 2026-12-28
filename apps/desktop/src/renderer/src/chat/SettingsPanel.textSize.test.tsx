// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import { initialUpdateState } from '@shared/update';
import { useTextSizePreference } from '../textSize';
import { SettingsScreen } from './SettingsPanel';
import type { AppUpdateController } from './useAppUpdate';

vi.mock('./useAppUpdate', () => ({
  useAppUpdate: (): AppUpdateController => ({
    state: initialUpdateState('1.2.3', true),
    blockedBy: null,
    downloadFailed: false,
    check: async () => ({ result: 'checked', state: initialUpdateState('1.2.3', true) }),
    download: () => {},
    install: async () => false,
    dismissBlock: () => {},
    dismiss: () => {},
  }),
}));

const signedIn: AuthState = {
  status: 'signed-in',
  environment: { preset: 'hosted', label: 'Production', url: 'https://example.invalid' },
  hostedAvailable: true,
  storage: 'available',
  busy: 'idle',
  user: { id: 'u1' },
};

/** The panel's other sections call unrelated preload methods on mount; they get a result that never settles and doubles as an unsubscribe. */
const inert = (): (() => void) & { then: () => unknown; catch: () => unknown } =>
  Object.assign(() => {}, { then: () => inert(), catch: () => inert() });

const preloadStub = () => new Proxy({}, { get: () => new Proxy({}, { get: () => () => inert() }) });

let container: HTMLDivElement;
let root: Root;

const button = (part: 'smaller' | 'reset' | 'larger') =>
  container.querySelector<HTMLElement>(`[data-testid="settings-text-size-${part}-btn"]`);

function renderSettings() {
  act(() =>
    root.render(
      <CssVarsProvider>
        <SettingsScreen auth={signedIn} section="general" onClose={() => {}} />
      </CssVarsProvider>
    )
  );
}

describe('the Settings text size stepper', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('b4m', preloadStub());
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    useTextSizePreference.setState({ size: 100 });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('steps the size up and down and shows the percentage', () => {
    renderSettings();
    expect(button('reset')?.textContent).toBe('100%');

    act(() => button('larger')?.click());
    expect(useTextSizePreference.getState().size).toBe(110);
    expect(button('reset')?.textContent).toBe('110%');

    act(() => button('smaller')?.click());
    act(() => button('smaller')?.click());
    expect(useTextSizePreference.getState().size).toBe(90);
  });

  it('resets to 100% from the percentage, and does nothing past a limit', () => {
    useTextSizePreference.setState({ size: 150 });
    renderSettings();
    expect(button('larger')?.getAttribute('aria-disabled')).toBe('true');
    act(() => button('larger')?.click());
    expect(useTextSizePreference.getState().size).toBe(150);

    act(() => button('reset')?.click());
    expect(useTextSizePreference.getState().size).toBe(100);
    expect(button('reset')?.getAttribute('aria-disabled')).toBe('true');
  });
});
