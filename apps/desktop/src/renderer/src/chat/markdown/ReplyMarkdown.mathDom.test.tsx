// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import 'katex/contrib/copy-tex';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReplyMarkdown } from './ReplyMarkdown';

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

// jsdom does no layout, so each display block reports the widths set here.
const widths = { scroll: 0, client: 0 };
type FakeObserver = { callback: () => void; observing: boolean; disconnected: boolean };
const observers: FakeObserver[] = [];
const live = () => observers.filter(o => o.observing && !o.disconnected);
const resize = () => act(() => live().forEach(o => o.callback()));
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  widths.scroll = 0;
  widths.client = 0;
  observers.length = 0;
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('katex-display') ? widths.scroll : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('katex-display') ? widths.client : 0;
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly state: FakeObserver;
      constructor(callback: () => void) {
        this.state = { callback, observing: false, disconnected: false };
        observers.push(this.state);
      }
      observe() {
        this.state.observing = true;
      }
      disconnect() {
        this.state.disconnected = true;
      }
    }
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render(text: string, streaming = false): void {
  act(() =>
    root.render(
      <CssVarsProvider>
        <ReplyMarkdown text={text} streaming={streaming} />
      </CssVarsProvider>
    )
  );
}

const displayBlock = () => container.querySelector<HTMLElement>('.katex-display');
const WIDE = 'Wide:\n\n$$\nS = 1 + \\frac{1}{2} + \\frac{1}{3} + \\frac{1}{4}\n$$';

describe('ReplyMarkdown math overflow', () => {
  it('makes a display block a Tab stop only while it overflows', () => {
    widths.scroll = 900;
    widths.client = 320;
    render(WIDE);
    expect(displayBlock()?.getAttribute('tabindex')).toBe('0');

    widths.client = 1000;
    resize();
    expect(displayBlock()?.hasAttribute('tabindex')).toBe(false);
  });

  it('keeps one live observer across streamed updates and none after unmount', () => {
    render(WIDE.slice(0, -2), true);
    render(WIDE, true);
    render(WIDE);
    expect(live()).toHaveLength(1);
    act(() => root.unmount());
    expect(live()).toHaveLength(0);
    root = createRoot(container);
  });

  it('leaves a display block that fits out of the tab order', () => {
    widths.scroll = 200;
    widths.client = 320;
    render(WIDE);
    expect(displayBlock()).not.toBeNull();
    expect(displayBlock()?.hasAttribute('tabindex')).toBe(false);
  });
});

describe('ReplyMarkdown math copy', () => {
  it('copies a selection of rendered math as its TeX source', () => {
    render('Energy $$E = mc^2$$ here.');
    const katex = container.querySelector('.katex');
    expect(katex).not.toBeNull();
    const range = document.createRange();
    range.selectNode(katex as Node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    const setData = vi.fn<(type: string, value: string) => void>();
    const event = Object.assign(new Event('copy', { bubbles: true, cancelable: true }), { clipboardData: { setData } });
    document.dispatchEvent(event);

    expect(setData).toHaveBeenCalledWith('text/plain', '$E = mc^2$');
  });
});

describe('ReplyMarkdown open math while streaming', () => {
  it('shows the unclosed source in tertiary monospace, not the error colour', () => {
    render('Integrating term by term:\n\n$$\n\\int_0^1 x^2 \\, dx = \\frac{1', true);
    const open = container.querySelector<HTMLElement>('[data-testid="chat-markdown-open-math"]');
    expect(open?.textContent).toBe('$$\n\\int_0^1 x^2 \\, dx = \\frac{1');
    const style = getComputedStyle(open as HTMLElement);
    expect(style.color).toContain('--joy-palette-text-tertiary');
    expect(style.fontFamily).toContain('--joy-fontFamily-code');
    expect(container.querySelector('.katex-error')).toBeNull();
  });
});
