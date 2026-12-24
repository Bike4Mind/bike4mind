// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WhatsNewFile, WhatsNewVersion } from '@shared/whatsNew';
import type { WhatsNewLaunchInfo } from '@shared/whatsNewNotes';
import { WhatsNewSection } from './WhatsNewSection';
import { parseWhatsNewFile, requestWhatsNewReveal } from './whatsNewData';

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

const RELEASE = 'https://example.invalid/releases/desktop-v0.5.0';

function version(name: string, entries: WhatsNewVersion['entries'] = []): WhatsNewVersion {
  return { version: name, date: '2026-12-01', entries };
}

const NOTES: WhatsNewFile = {
  versions: [
    version('0.5.0', [
      { category: 'new', text: 'Five new' },
      { category: 'fixed', text: 'Five fixed' },
    ]),
    version('0.4.0', [{ category: 'improved', text: 'Four improved' }]),
    version('0.3.0'),
    version('0.2.0', [{ category: 'fixed', text: 'Two fixed' }]),
  ],
};

const bridge = {
  getLaunchInfo: vi.fn<() => Promise<WhatsNewLaunchInfo>>(),
  markSeen: vi.fn(async () => {}),
};
const openExternal = vi.fn();

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  bridge.getLaunchInfo.mockReset();
  openExternal.mockReset();
  (window as unknown as { b4m: unknown }).b4m = { whatsNew: bridge, shell: { openExternal } };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(props: { notes?: WhatsNewFile; releaseUrl?: string | null; currentVersion?: string } = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider>
        <WhatsNewSection
          currentVersion={props.currentVersion ?? '0.5.0'}
          releaseUrl={props.releaseUrl === undefined ? RELEASE : props.releaseUrl}
          notes={props.notes ?? NOTES}
        />
      </CssVarsProvider>
    );
  });
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const shownVersions = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="whats-new-version"]')].map(node => node.dataset.version);

describe('WhatsNewSection', () => {
  it('shows skeleton lines while the launch info is pending', async () => {
    bridge.getLaunchInfo.mockReturnValue(new Promise(() => {}));
    await mount();
    expect(byTestId('whats-new-loading')?.querySelectorAll('.MuiSkeleton-root')).toHaveLength(3);
    expect(shownVersions()).toEqual([]);
  });

  it('opens on the installed version plus those since the last run, with categories and the installed chip', async () => {
    bridge.getLaunchInfo.mockResolvedValue({ currentVersion: '0.5.0', previousVersion: '0.3.0', seenVersion: null });
    await mount();

    expect(shownVersions()).toEqual(['0.5.0', '0.4.0']);
    const installed = document.querySelector('[data-version="0.5.0"]');
    expect(installed?.querySelector('[data-testid="whats-new-installed-chip"]')?.textContent).toBe(
      "You're on this version"
    );
    expect(document.querySelector('[data-version="0.4.0"] [data-testid="whats-new-installed-chip"]')).toBeNull();
    expect(installed?.querySelector('[data-testid="whats-new-category-new"]')?.textContent).toContain('Five new');
    expect(installed?.querySelector('[data-testid="whats-new-category-fixed"]')?.textContent).toContain('Five fixed');
    expect(installed?.querySelector('[data-testid="whats-new-category-improved"]')).toBeNull();
  });

  it('reveals older versions on request, including one with no user-facing changes', async () => {
    bridge.getLaunchInfo.mockResolvedValue({ currentVersion: '0.5.0', previousVersion: null, seenVersion: null });
    await mount();

    expect(shownVersions()).toEqual(['0.5.0']);
    act(() => byTestId('whats-new-show-older-btn')?.click());
    expect(shownVersions()).toEqual(['0.5.0', '0.4.0', '0.3.0', '0.2.0']);
    expect(byTestId('whats-new-show-older-btn')).toBeNull();
    expect(document.querySelector('[data-version="0.3.0"]')?.textContent).toContain(
      'Behind-the-scenes updates; nothing new to try in this version.'
    );
  });

  it('opens on at most five versions', async () => {
    const many: WhatsNewFile = {
      versions: Array.from({ length: 7 }, (_, index) => version(`0.${9 - index}.0`, [{ category: 'new', text: 'x' }])),
    };
    bridge.getLaunchInfo.mockResolvedValue({ currentVersion: '0.9.0', previousVersion: '0.1.0', seenVersion: null });
    await mount({ notes: many, currentVersion: '0.9.0' });

    expect(shownVersions()).toHaveLength(5);
    act(() => byTestId('whats-new-show-older-btn')?.click());
    expect(shownVersions()).toHaveLength(7);
  });

  it('says so quietly when no notes are bundled', async () => {
    bridge.getLaunchInfo.mockResolvedValue({ currentVersion: '0.5.0', previousVersion: null, seenVersion: null });
    await mount({ notes: { versions: [] } });

    expect(byTestId('whats-new-empty-text')?.textContent).toBe('No release notes are bundled with this build.');
    expect(shownVersions()).toEqual([]);
    expect(byTestId('whats-new-show-older-btn')).toBeNull();
  });

  it('reports a failed launch info, still lists the bundle, and retries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    bridge.getLaunchInfo.mockRejectedValueOnce(new Error('ipc down'));
    await mount();

    expect(byTestId('whats-new-error')?.textContent).toContain("Couldn't load what's new.");
    expect(shownVersions()).toEqual(['0.5.0']);

    bridge.getLaunchInfo.mockResolvedValueOnce({
      currentVersion: '0.5.0',
      previousVersion: '0.3.0',
      seenVersion: null,
    });
    await act(async () => byTestId('whats-new-retry-btn')?.click());
    expect(byTestId('whats-new-error')).toBeNull();
    expect(shownVersions()).toEqual(['0.5.0', '0.4.0']);
    warn.mockRestore();
  });

  it('opens the release page from the header, and hides the link without one', async () => {
    bridge.getLaunchInfo.mockResolvedValue({ currentVersion: '0.5.0', previousVersion: null, seenVersion: null });
    await mount();
    expect(byTestId('update-release-notes-btn')?.textContent).toBe('View on GitHub');
    act(() => byTestId('update-release-notes-btn')?.click());
    expect(openExternal).toHaveBeenCalledWith(RELEASE);

    act(() => root?.unmount());
    root = null;
    await mount({ releaseUrl: null });
    expect(byTestId('update-release-notes-btn')).toBeNull();
  });

  it('scrolls itself into view when the after-update card asked for it', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    bridge.getLaunchInfo.mockResolvedValue({ currentVersion: '0.5.0', previousVersion: null, seenVersion: null });
    requestWhatsNewReveal();
    await mount();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    act(() => root?.unmount());
    root = null;
    await mount();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});

describe('parseWhatsNewFile', () => {
  it('passes a valid file through', () => {
    const report = vi.fn();
    expect(parseWhatsNewFile(NOTES, report)).toEqual(NOTES);
    expect(report).not.toHaveBeenCalled();
  });

  it('falls back to no notes and reports a malformed file', () => {
    const report = vi.fn();
    expect(parseWhatsNewFile({ versions: [{ version: '0.1.0', date: 'yesterday', entries: [] }] }, report)).toEqual({
      versions: [],
    });
    expect(report).toHaveBeenCalledWith(expect.stringContaining('malformed'));
  });
});
