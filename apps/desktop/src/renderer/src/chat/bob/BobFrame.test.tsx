// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BobCard,
  BobCenteredState,
  BobLoading,
  BobMark,
  BobPageHeader,
  BobScope,
  BobSection,
  BobStage,
} from './BobFrame';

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

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.documentElement.removeAttribute('data-joy-color-scheme');
});

function mount(ui: React.ReactElement, mode: 'light' | 'dark' = 'dark') {
  window.localStorage.setItem('joy-mode', mode);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<CssVarsProvider defaultMode={mode}>{ui}</CssVarsProvider>));
  return host;
}

function panelOf(mode: 'light' | 'dark') {
  const el = mount(<BobScope testId="scope">x</BobScope>, mode);
  const scope = el.querySelector<HTMLElement>('[data-testid="scope"]')!;
  const sheets = Array.from(document.querySelectorAll('style')).map(s => s.textContent ?? '');
  return { mode: scope.dataset.bobMode, css: sheets.join('\n') };
}

describe('BobFrame', () => {
  it('renders every shared component', () => {
    let endEl: HTMLDivElement | null = null;
    const el = mount(
      <BobScope>
        <BobPageHeader
          title="Header"
          start={<span>s</span>}
          end={<span>e</span>}
          endRef={n => {
            endEl = n;
          }}
        />
        <BobStage centered>
          <BobMark />
          <BobSection title="First" note="A note" testId="sec">
            <BobCard testId="card">body</BobCard>
          </BobSection>
          <BobCenteredState title="Oops" body="Body" actions={<button>Go</button>} testId="state" />
          <BobLoading label="Loading" testId="loading" />
        </BobStage>
      </BobScope>
    );
    expect(el.querySelector('header')?.textContent).toContain('Header');
    expect(endEl).not.toBeNull();
    expect(el.querySelector('[data-testid="sec"] h2')?.textContent).toBe('First');
    expect(el.querySelector('[data-testid="card"]')?.textContent).toBe('body');
    expect(el.querySelector('[data-testid="state"] h2')?.textContent).toBe('Oops');
    expect(el.querySelector('[data-testid="loading"]')?.getAttribute('role')).toBe('status');
    expect(el.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('writes different --bob-panel values for light and dark', () => {
    const dark = panelOf('dark');
    act(() => root?.unmount());
    host?.remove();
    const light = panelOf('light');
    expect(dark.mode).toBe('dark');
    expect(light.mode).toBe('light');
    expect(dark.css).toContain('--bob-panel:#161a1f');
    expect(light.css).toContain('--bob-panel:#ffffff');
  });
});
