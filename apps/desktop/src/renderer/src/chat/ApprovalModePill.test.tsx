// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { ApprovalModePill } from './ApprovalModePill';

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

describe('ApprovalModePill', () => {
  it('marks the portaled mode menu no-drive, so an agent driving this app cannot grant itself full access', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() =>
      root?.render(
        <CssVarsProvider theme={desktopTheme}>
          <ApprovalModePill mode="ask" onSelect={vi.fn()} />
        </CssVarsProvider>
      )
    );
    act(() => (document.querySelector('[data-testid="approval-mode-btn"]') as HTMLElement).click());
    const full = document.querySelector('[data-testid="approval-mode-option-full"]');
    expect(full).not.toBeNull();
    expect(full?.closest('[data-agent-no-drive]')?.getAttribute('data-agent-no-drive')).toBe('the approval mode menu');
  });
});
