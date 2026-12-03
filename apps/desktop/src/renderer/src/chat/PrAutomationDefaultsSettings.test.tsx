// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PR_AUTOMATIONS,
  PR_DEFAULT_KEYS,
  type PrAutomationDefaults,
  type PrDefaultKey,
} from '@shared/prAutomationDefaults';
import { desktopTheme } from '../theme';
import {
  PrAutomationDefaultsSettings,
  prAutomationDefaultsSummary,
  usePrAutomationDefaults,
} from './PrAutomationDefaultsSettings';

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

const getAutomationDefaults = vi.fn<() => Promise<PrAutomationDefaults>>();
const setAutomationDefault = vi.fn<(option: PrDefaultKey, enabled: boolean) => Promise<PrAutomationDefaults>>();

function Harness() {
  const [defaults, save, error] = usePrAutomationDefaults();
  return (
    <>
      <span data-testid="summary">{prAutomationDefaultsSummary(defaults)}</span>
      <PrAutomationDefaultsSettings
        defaults={defaults}
        onChange={(option, enabled) => void save(option, enabled)}
        error={error}
      />
    </>
  );
}

let root: Root;
let host: HTMLElement;
const byTestId = (id: string) => document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);

async function mount() {
  root = createRoot(host);
  await act(async () =>
    root.render(
      <CssVarsProvider theme={desktopTheme}>
        <Harness />
      </CssVarsProvider>
    )
  );
}

beforeEach(async () => {
  getAutomationDefaults.mockReset().mockResolvedValue(DEFAULT_PR_AUTOMATIONS);
  setAutomationDefault
    .mockReset()
    .mockImplementation(async (option, enabled) => ({ ...DEFAULT_PR_AUTOMATIONS, [option]: enabled }));
  Object.assign(window, { b4m: { pullRequests: { getAutomationDefaults, setAutomationDefault } } });
  host = document.createElement('div');
  document.body.appendChild(host);
  await mount();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('PrAutomationDefaultsSettings', () => {
  it('shows every default off, and saves one that is switched on', async () => {
    expect(byTestId('summary')?.textContent).toBe('All off for new pull requests');
    for (const id of ['autofix', 'automerge', 'autoarchive']) {
      expect(byTestId(`settings-pr-default-${id}-switch`)?.checked).toBe(false);
      expect(byTestId(`settings-pr-review-default-${id === 'autofix' ? 'autoreview' : id}-switch`)?.checked).toBe(
        false
      );
    }
    await act(async () => byTestId('settings-pr-default-autoarchive-switch')?.click());
    expect(setAutomationDefault).toHaveBeenCalledWith('autoArchive', true);
    expect(byTestId('settings-pr-default-autoarchive-switch')?.checked).toBe(true);
    expect(byTestId('summary')?.textContent).toBe('1 of 6 on for new pull requests');
  });

  it('saves a review default from its own group', async () => {
    expect(byTestId('settings-pr-defaults-review')?.textContent).toContain('Pull requests you review');
    await act(async () => byTestId('settings-pr-review-default-autoreview-switch')?.click());
    expect(setAutomationDefault).toHaveBeenCalledWith('reviewAutoReview', true);
    expect(byTestId('settings-pr-review-default-autoreview-switch')?.checked).toBe(true);
    expect(byTestId('settings-pr-default-autofix-switch')?.checked).toBe(false);
  });

  it('says when the value could not be saved', async () => {
    setAutomationDefault.mockRejectedValueOnce(new Error('disk full'));
    await act(async () => byTestId('settings-pr-default-autofix-switch')?.click());
    expect(byTestId('settings-pr-defaults-error')?.textContent).toContain('Could not save this setting');
    expect(byTestId('settings-pr-default-autofix-switch')?.checked).toBe(false);
  });

  it('says when the value could not be loaded', async () => {
    await act(async () => root.unmount());
    getAutomationDefaults.mockRejectedValueOnce(new Error('no store'));
    await mount();
    expect(byTestId('settings-pr-defaults-error')?.textContent).toContain('Could not load this setting');
    expect(byTestId('summary')?.textContent).toBe('Loading');
  });

  it('says when all are on', () => {
    const allOn = Object.fromEntries(PR_DEFAULT_KEYS.map(key => [key, true])) as PrAutomationDefaults;
    expect(prAutomationDefaultsSummary(allOn)).toBe('All on for new pull requests');
  });
});
