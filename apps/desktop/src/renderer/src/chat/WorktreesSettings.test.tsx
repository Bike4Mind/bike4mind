// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import type { WorktreesState } from './useWorktrees';
import { WorktreesView } from './WorktreesSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  // jsdom has no matchMedia; CssVarsProvider reads the system color scheme through it.
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  host?.remove();
  root = null;
  host = null;
});

const state: WorktreesState = {
  projects: [
    {
      directory: '/repo',
      name: 'repo',
      error: null,
      worktrees: [
        {
          path: '/repo/.wt/a',
          branch: 'feat/a',
          safe: true,
          reason: null,
          owner: null,
          lastCommit: null,
          state: 'clean',
        },
      ],
    },
  ],
  loading: false,
  busy: false,
  report: [],
  removeOne: vi.fn(async () => {}),
  removeAllSafe: vi.fn(async () => {}),
  reveal: vi.fn(async () => {}),
};

describe('WorktreesView', () => {
  it('marks the remove button no-drive, so an agent driving this app cannot delete a checkout', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() =>
      root?.render(
        <CssVarsProvider theme={desktopTheme}>
          <WorktreesView state={state} />
        </CssVarsProvider>
      )
    );
    const remove = host.querySelector('[data-testid="worktrees-remove-btn"]');
    expect(remove).not.toBeNull();
    expect(remove?.closest('[data-agent-no-drive]')?.getAttribute('data-agent-no-drive')).toBe('the worktree settings');
  });
});
