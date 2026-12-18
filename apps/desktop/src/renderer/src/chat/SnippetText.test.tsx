// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it } from 'vitest';
import { desktopTheme } from '../theme';
import { SnippetText, snippetParts } from './SnippetText';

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
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(snippet: string): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <SnippetText snippet={snippet} />
      </CssVarsProvider>
    )
  );
  return host;
}

describe('snippetParts', () => {
  it('splits on mark pairs and keeps the text around them', () => {
    expect(snippetParts('the <mark>budget</mark> for <mark>Q3</mark>.')).toEqual([
      { text: 'the ', marked: false },
      { text: 'budget', marked: true },
      { text: ' for ', marked: false },
      { text: 'Q3', marked: true },
      { text: '.', marked: false },
    ]);
  });

  it('leaves an unpaired mark tag as plain text', () => {
    expect(snippetParts('a <mark>dangling')).toEqual([{ text: 'a <mark>dangling', marked: false }]);
    expect(snippetParts('')).toEqual([]);
  });
});

describe('SnippetText', () => {
  it('highlights a matched term in a mark element', () => {
    const rendered = render('the <mark>budget</mark> line');
    const marks = rendered.querySelectorAll('mark');
    expect(marks).toHaveLength(1);
    expect(marks[0].textContent).toBe('budget');
    expect(rendered.textContent).toBe('the budget line');
  });

  it('renders HTML in a message as text, never as elements', () => {
    const payload = '<img src=x onerror="window.__pwned=1"> and <mark><script>alert(1)</script></mark>';
    const rendered = render(payload);
    expect(rendered.querySelector('img')).toBeNull();
    expect(rendered.querySelector('script')).toBeNull();
    expect(rendered.querySelectorAll('mark')).toHaveLength(1);
    expect(rendered.querySelector('mark')?.textContent).toBe('<script>alert(1)</script>');
    expect(rendered.textContent).toBe('<img src=x onerror="window.__pwned=1"> and <script>alert(1)</script>');
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });
});
