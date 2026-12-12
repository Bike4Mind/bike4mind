// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialUpdateState, reduceUpdate } from '@shared/update';
import type { WhatsNewFile } from '@shared/whatsNew';
import type { WhatsNewLaunchInfo } from '@shared/whatsNewNotes';
import { AppNotices } from './AppNotices';
import type { AppUpdateController } from './useAppUpdate';
import { AppWhatsNewCard } from './WhatsNewCard';
import { takeWhatsNewReveal } from './whatsNewData';

const NOTES = vi.hoisted((): WhatsNewFile => ({
  versions: [
    {
      version: '0.5.0',
      date: '2026-12-01',
      entries: [
        { category: 'new', text: 'a' },
        { category: 'fixed', text: 'b' },
      ],
    },
    { version: '0.4.0', date: '2026-11-01', entries: [{ category: 'improved', text: 'c' }] },
    { version: '0.3.0', date: '2026-10-01', entries: [] },
  ],
}));
// The bundled file is a placeholder; AppNotices reads it, so these tests give it content.
vi.mock('@shared/whats-new.json', () => ({ default: NOTES }));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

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

const UPGRADED: WhatsNewLaunchInfo = { currentVersion: '0.5.0', previousVersion: '0.3.0', seenVersion: null };

const bridge = {
  getLaunchInfo: vi.fn<() => Promise<WhatsNewLaunchInfo>>(),
  markSeen: vi.fn(async (_version: string) => {}),
};

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  bridge.getLaunchInfo.mockReset();
  bridge.markSeen.mockClear();
  navigate.mockClear();
  takeWhatsNewReveal();
  (window as unknown as { b4m: unknown }).b4m = {
    whatsNew: bridge,
    update: { dismiss: vi.fn() },
    shell: { openExternal: vi.fn() },
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<CssVarsProvider>{node}</CssVarsProvider>);
  });
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('AppWhatsNewCard', () => {
  it('announces the upgrade with the counts since the previous version', async () => {
    bridge.getLaunchInfo.mockResolvedValue(UPGRADED);
    await render(<AppWhatsNewCard notes={NOTES} />);

    const card = byTestId('whats-new-card');
    expect(card?.getAttribute('role')).toBe('status');
    expect(byTestId('whats-new-card-title')?.textContent).toBe('Updated to 0.5.0');
    expect(byTestId('whats-new-card-summary')?.textContent).toBe('1 new, 1 improved, 1 fixed since 0.3.0.');
    expect(byTestId('whats-new-card-close-btn')?.getAttribute('aria-label')).toBe('Dismiss');
  });

  it.each<[string, WhatsNewLaunchInfo]>([
    ['a first launch', { ...UPGRADED, previousVersion: null }],
    ['the same version', { ...UPGRADED, previousVersion: '0.5.0' }],
    ['a downgrade', { ...UPGRADED, previousVersion: '0.6.0' }],
    ['an already seen version', { ...UPGRADED, seenVersion: '0.5.0' }],
    ['versions with no entries', { currentVersion: '0.3.0', previousVersion: '0.2.0', seenVersion: null }],
  ])('stays hidden after %s', async (_label, launch) => {
    bridge.getLaunchInfo.mockResolvedValue(launch);
    await render(<AppWhatsNewCard notes={NOTES} />);
    expect(byTestId('whats-new-card')).toBeNull();
  });

  it.each(['whats-new-card-dismiss-btn', 'whats-new-card-close-btn'])('marks the version seen from %s', async id => {
    bridge.getLaunchInfo.mockResolvedValue(UPGRADED);
    await render(<AppWhatsNewCard notes={NOTES} />);

    act(() => byTestId(id)?.click());
    expect(bridge.markSeen).toHaveBeenCalledWith('0.5.0');
    expect(byTestId('whats-new-card')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('dismisses on Esc while the card has focus', async () => {
    bridge.getLaunchInfo.mockResolvedValue(UPGRADED);
    await render(<AppWhatsNewCard notes={NOTES} />);

    const button = byTestId('whats-new-card-see-btn');
    button?.focus();
    act(() => {
      button?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(bridge.markSeen).toHaveBeenCalledWith('0.5.0');
    expect(byTestId('whats-new-card')).toBeNull();
  });

  it('opens Settings on About and asks the section to reveal itself', async () => {
    bridge.getLaunchInfo.mockResolvedValue(UPGRADED);
    await render(<AppWhatsNewCard notes={NOTES} />);

    act(() => byTestId('whats-new-card-see-btn')?.click());
    expect(bridge.markSeen).toHaveBeenCalledWith('0.5.0');
    expect(navigate).toHaveBeenCalledWith({ to: '/settings', search: { section: 'about' } });
    expect(takeWhatsNewReveal()).toBe(true);
    expect(byTestId('whats-new-card')).toBeNull();
  });
});

describe('AppNotices', () => {
  function controllerFor(state: AppUpdateController['state']): AppUpdateController {
    return {
      state,
      blockedBy: null,
      downloadFailed: false,
      check: vi.fn(),
      download: vi.fn(),
      install: vi.fn(async () => false),
      dismissBlock: vi.fn(),
      dismiss: vi.fn(),
    };
  }

  it('holds the card while an update is on offer', async () => {
    bridge.getLaunchInfo.mockResolvedValue(UPGRADED);
    const offered = reduceUpdate(initialUpdateState('0.5.0', true), { type: 'available', version: '0.6.0', at: 1 });
    await render(<AppNotices controller={controllerFor(offered)} />);

    expect(byTestId('update-notice')).not.toBeNull();
    expect(byTestId('whats-new-card')).toBeNull();
  });

  it('shows the card once nothing is on offer', async () => {
    bridge.getLaunchInfo.mockResolvedValue(UPGRADED);
    await render(<AppNotices controller={controllerFor(initialUpdateState('0.5.0', true))} />);
    expect(byTestId('update-notice')).toBeNull();
    expect(byTestId('whats-new-card')).not.toBeNull();
  });
});
