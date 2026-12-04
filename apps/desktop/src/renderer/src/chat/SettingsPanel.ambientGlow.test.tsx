// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import { initialUpdateState } from '@shared/update';
import { useAmbientGlowPreference } from '../ambientGlow';
import { SettingsScreen } from './SettingsPanel';
import type { AppUpdateController } from './useAppUpdate';

vi.mock('./useAppUpdate', () => ({
  useAppUpdate: (): AppUpdateController => ({
    state: initialUpdateState('1.2.3', true),
    blockedBy: null,
    downloadFailed: false,
    check: () => {},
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

const recordAmbientGlowChoice = vi.fn(async () => undefined);
/** The panel's other sections call unrelated preload methods on mount; they get a result that never settles and doubles as an unsubscribe. */
const inert = (): (() => void) & { then: () => unknown; catch: () => unknown } =>
  Object.assign(() => {}, { then: () => inert(), catch: () => inert() });

const preloadStub = (real: Record<string, Record<string, unknown>>) =>
  new Proxy(real, {
    get: (target, namespace: string) => target[namespace] ?? new Proxy({}, { get: () => () => inert() }),
  });

let container: HTMLDivElement;
let root: Root;

describe('the Settings ambient glow switch', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('b4m', preloadStub({ appearance: { recordAmbientGlowChoice } }));
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    useAmbientGlowPreference.setState({ enabled: true, promptSeen: false });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    recordAmbientGlowChoice.mockClear();
    vi.unstubAllGlobals();
  });

  it('applies the choice, retires the prompt and reports it as a settings choice', () => {
    act(() =>
      root.render(
        <CssVarsProvider>
          <SettingsScreen auth={signedIn} section="general" onClose={() => {}} />
        </CssVarsProvider>
      )
    );
    const input = container.querySelector<HTMLInputElement>('[data-testid="settings-ambient-glow-switch"]');
    expect(input).not.toBeNull();

    act(() => input?.click());

    expect(useAmbientGlowPreference.getState()).toMatchObject({ enabled: false, promptSeen: true });
    expect(recordAmbientGlowChoice).toHaveBeenCalledWith({ enabled: false, source: 'settings' });
  });
});
