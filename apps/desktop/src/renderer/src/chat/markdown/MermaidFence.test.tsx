// @vitest-environment jsdom
import { CssVarsProvider, useColorScheme } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MermaidResult } from '../mermaidDiagram';
import { openToRange, paintMatches, scopeRanges } from '../findHighlight';
import { countOccurrences, findPattern } from '../threadFind';
import { MermaidFence } from './MermaidFence';
import { ReplyMarkdown } from './ReplyMarkdown';
import { ReplyRenderOptionsContext } from './replyRenderOptions';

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

const renderMermaidDiagram = vi.fn<(source: string, mode: 'light' | 'dark') => Promise<MermaidResult>>();
vi.mock('../mermaidDiagram', () => ({
  renderMermaidDiagram: (source: string, mode: 'light' | 'dark') => renderMermaidDiagram(source, mode),
}));

const SOURCE = 'flowchart TD\n  A --> B';
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  renderMermaidDiagram
    .mockReset()
    .mockImplementation(async source => ({ ok: true, svg: `<svg><text>${source}</text></svg>` }));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(
  fences: { code: string; mode?: 'light' | 'dark' }[] = [{ code: SOURCE }],
  streaming = false
): Promise<void> {
  await act(async () =>
    root.render(
      <CssVarsProvider>
        <ReplyRenderOptionsContext.Provider value={{ streaming }}>
          {fences.map(({ code, mode = 'light' }, index) => (
            <MermaidFence key={index} code={code} mode={mode} />
          ))}
        </ReplyRenderOptionsContext.Provider>
      </CssVarsProvider>
    )
  );
}

const one = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];

describe('MermaidFence', () => {
  it('draws the diagram as an image, never as inline svg markup', async () => {
    await render();

    const img = one('chat-markdown-mermaid-svg');
    expect(img?.tagName).toBe('IMG');
    expect(img?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(decodeURIComponent(img?.getAttribute('src') ?? '')).toContain('A --> B');
    expect(container.querySelector('svg text')).toBeNull();
    expect(one('reply-codeblock-language')?.textContent).toBe('mermaid');
  });

  it('keeps the source collapsed behind a Source disclosure that opens', async () => {
    await render();

    const details = one('chat-markdown-mermaid-source') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(one('chat-markdown-mermaid-source-summary')?.textContent).toBe('Source');
    expect(details.querySelector('[data-testid="chat-markdown-code-block"]')?.textContent).toBe(SOURCE);

    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(details.open).toBe(true);
    // The bare block draws no second toolbar inside the frame.
    expect(all('reply-codeblock-toolbar')).toHaveLength(1);
  });

  it('shows a placeholder while the diagram is being drawn', async () => {
    renderMermaidDiagram.mockReturnValue(new Promise(() => {}));
    await render();

    expect(one('chat-markdown-mermaid-drawing')?.textContent).toBe('Drawing diagram...');
    expect(one('chat-markdown-mermaid')).toBeNull();
    // The Source footer is already there, closed, and Copy code waits for the picture.
    const details = one('chat-markdown-mermaid-source') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(one('chat-markdown-mermaid-source-summary')?.textContent).toBe('Source');
    expect(details.querySelector('[data-testid="chat-markdown-code-block"]')?.textContent).toContain(SOURCE);
    expect(one('reply-codeblock-toolbar')).toBeNull();
  });

  it('keeps a Source opened while drawing open once the picture arrives', async () => {
    let settle: (result: MermaidResult) => void = () => {};
    renderMermaidDiagram.mockReturnValue(new Promise(resolve => (settle = resolve)));
    await render();
    const details = one('chat-markdown-mermaid-source') as HTMLDetailsElement;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });

    await act(async () => settle({ ok: true, svg: '<svg />' }));

    expect(one('chat-markdown-mermaid-svg')).not.toBeNull();
    expect(one('chat-markdown-mermaid-source')).toBe(details);
    expect(details.open).toBe(true);
  });

  it('falls back to the code block with a note when mermaid cannot read the source', async () => {
    renderMermaidDiagram.mockResolvedValue({ ok: false, reason: 'invalid' });
    await render([{ code: 'flowchart TD\n  A -->' }]);

    expect(one('chat-markdown-code-block')?.getAttribute('data-language')).toBe('mermaid');
    expect(one('chat-markdown-mermaid-note')?.textContent).toBe(
      'This diagram could not be drawn - mermaid could not read its source.'
    );
    expect(one('chat-markdown-mermaid-svg')).toBeNull();
  });

  it('says a diagram kind that needs html labels renders in the web app', async () => {
    renderMermaidDiagram.mockResolvedValue({ ok: false, reason: 'html-labels' });
    await render([{ code: 'journey\n  title Day' }]);

    expect(one('chat-markdown-code-block')).not.toBeNull();
    expect(one('chat-markdown-mermaid-note')?.textContent).toBe('This kind of diagram renders in the web app.');
  });

  it('falls back to the code block when the drawn image fails to load', async () => {
    await render();

    await act(async () => {
      one('chat-markdown-mermaid-svg')?.dispatchEvent(new Event('error'));
    });
    expect(one('chat-markdown-mermaid')).toBeNull();
    expect(one('chat-markdown-mermaid-note')?.textContent).toBe('This diagram could not be drawn as a picture.');
  });

  it('shows a streaming fence as code and does not try to draw it', async () => {
    await render([{ code: SOURCE }], true);

    expect(one('chat-markdown-code-block')?.getAttribute('data-language')).toBe('mermaid');
    expect(one('chat-markdown-mermaid-drawing')).toBeNull();
    expect(renderMermaidDiagram).not.toHaveBeenCalled();
  });

  it('draws once the round stops streaming', async () => {
    await render([{ code: SOURCE }], true);
    await render([{ code: SOURCE }], false);

    expect(renderMermaidDiagram).toHaveBeenCalledTimes(1);
    expect(one('chat-markdown-mermaid-svg')).not.toBeNull();
  });

  it('redraws in the new colors when the theme mode changes', async () => {
    await render([{ code: SOURCE, mode: 'light' }]);
    await render([{ code: SOURCE, mode: 'dark' }]);

    expect(renderMermaidDiagram.mock.calls.map(([, mode]) => mode)).toEqual(['light', 'dark']);
  });

  it('ignores a draw that settles after the theme already changed', async () => {
    let settleLight: (result: MermaidResult) => void = () => {};
    renderMermaidDiagram.mockImplementation((_source, mode) =>
      mode === 'light'
        ? new Promise(resolve => (settleLight = resolve))
        : Promise.resolve({ ok: true, svg: '<svg><text>dark</text></svg>' })
    );
    await render([{ code: SOURCE, mode: 'light' }]);
    await render([{ code: SOURCE, mode: 'dark' }]);
    await act(async () => settleLight({ ok: true, svg: '<svg><text>light</text></svg>' }));

    expect(decodeURIComponent(one('chat-markdown-mermaid-svg')?.getAttribute('src') ?? '')).toContain('dark');
  });

  it('draws every diagram in a reply that has several', async () => {
    await render([{ code: 'flowchart TD\n  A --> B' }, { code: 'flowchart LR\n  C --> D' }]);

    const sources = all('chat-markdown-mermaid-svg').map(img => decodeURIComponent(img.getAttribute('src') ?? ''));
    expect(sources).toHaveLength(2);
    expect(sources[0]).toContain('A --> B');
    expect(sources[1]).toContain('C --> D');
  });

  it('does not update after unmounting mid-draw', async () => {
    let settle: (result: MermaidResult) => void = () => {};
    renderMermaidDiagram.mockReturnValue(new Promise(resolve => (settle = resolve)));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await render();

    act(() => root.unmount());
    await act(async () => settle({ ok: true, svg: '<svg />' }));

    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
    root = createRoot(container);
  });
});

describe('a drawn fence in a reply across a theme switch', () => {
  it('keeps an opened Source open and redraws in the new colors', async () => {
    let setMode: ReturnType<typeof useColorScheme>['setMode'] = () => {};
    function ModeHandle() {
      setMode = useColorScheme().setMode;
      return null;
    }
    await act(async () =>
      root.render(
        <CssVarsProvider defaultMode="light">
          <ModeHandle />
          <ReplyMarkdown text={'```mermaid\n' + SOURCE + '\n```'} />
        </CssVarsProvider>
      )
    );
    const details = one('chat-markdown-mermaid-source') as HTMLDetailsElement;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });

    await act(async () => setMode('dark'));

    expect(one('chat-markdown-mermaid-source')).toBe(details);
    expect(details.open).toBe(true);
    expect(renderMermaidDiagram.mock.calls.map(([, mode]) => mode)).toEqual(['light', 'dark']);
  });
});

describe('find over a reply holding a drawn fence', () => {
  const REPLY =
    'The diagram below.\n\n```mermaid\nflowchart TD\n  Source --> diagram\n```\n\nIts Source is the diagram above.';

  const renderReply = () =>
    act(async () =>
      root.render(
        <CssVarsProvider>
          <div data-find-scope="r">
            <ReplyMarkdown text={REPLY} />
          </div>
        </CssVarsProvider>
      )
    );
  const scope = () => container.querySelector('[data-find-scope="r"]')!;

  it('paints exactly the occurrences the data counts, leaving out the fence chrome', async () => {
    await renderReply();
    for (const query of ['source', 'diagram', 'mermaid']) {
      const pattern = findPattern(query, false)!;
      expect(scopeRanges(scope(), pattern), query).toHaveLength(countOccurrences(REPLY, pattern));
    }
  });

  it('steps from a match in the folded source to the prose after it', async () => {
    await renderReply();
    const pattern = findPattern('source', false)!;
    const details = one('chat-markdown-mermaid-source') as HTMLDetailsElement;
    expect(details.open).toBe(false);

    const inSource = paintMatches(container, pattern, { scope: 'r', occurrence: 0 })!.range;
    expect(details.contains(inSource.startContainer)).toBe(true);
    await act(async () => {
      expect(openToRange(inSource)).toBe(true);
    });
    expect(details.open).toBe(true);

    const inProse = paintMatches(container, pattern, { scope: 'r', occurrence: 1 })!.range;
    expect(details.contains(inProse.startContainer)).toBe(false);
    expect(inProse.startContainer.textContent).toContain('Its Source is');
  });

  it('paints the folded source but not the placeholder while the diagram is still drawing', async () => {
    renderMermaidDiagram.mockReturnValue(new Promise(() => {}));
    await renderReply();
    expect(one('chat-markdown-mermaid-drawing')).not.toBeNull();

    const pattern = findPattern('diagram', false)!;
    const ranges = scopeRanges(scope(), pattern);
    expect(ranges).toHaveLength(countOccurrences(REPLY, pattern));
    expect(ranges.some(range => one('chat-markdown-mermaid-source')!.contains(range.startContainer))).toBe(true);
    expect(ranges.some(range => one('chat-markdown-mermaid-drawing')!.contains(range.startContainer))).toBe(false);
  });
});
