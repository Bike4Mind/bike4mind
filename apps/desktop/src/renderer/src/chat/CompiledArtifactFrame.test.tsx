// @vitest-environment jsdom
import { PUBLISH_SUPPORTED_DEPENDENCIES } from '@bike4mind/server-utils/services/publish/reactArtifactErrors';
import { CssVarsProvider, useColorScheme } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactCompileResult } from '@shared/artifactCompile';
import type { ChatArtifactView } from '@shared/chat';
import { CHART_PALETTES } from '../theme';
import { ArtifactCard } from './ArtifactCard';
import { compileFailureNote } from './CompiledArtifactFrame';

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

const component: ChatArtifactView = { id: 'r1', type: 'react', title: 'Counter', content: 'export default ...' };
const chart: ChatArtifactView = { id: 'c1', type: 'recharts', title: 'Spend', content: '{"chartType":"BarChart"}' };

const compile = vi.fn<(request: { type: string; content: string }) => Promise<ArtifactCompileResult>>();

let container: HTMLDivElement;
let root: Root;
let setMode: (mode: 'light' | 'dark') => void;

function ModeHandle() {
  const scheme = useColorScheme();
  setMode = scheme.setMode;
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  compile.mockReset();
  vi.stubGlobal('b4m', { artifacts: { compile } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const byTestId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);
const frame = () => byTestId<HTMLIFrameElement>('chat-artifact-frame');
const errorText = () => byTestId('chat-artifact-error')?.textContent;

async function renderCard(artifact: ChatArtifactView) {
  await act(async () =>
    root.render(
      <CssVarsProvider defaultMode="light">
        <ModeHandle />
        <ArtifactCard artifact={artifact} />
      </CssVarsProvider>
    )
  );
}

/** What the frame's window was sent, recorded in place of its real postMessage. */
function recordPosts() {
  const posts = vi.fn();
  const contentWindow = frame()!.contentWindow!;
  contentWindow.postMessage = posts as typeof contentWindow.postMessage;
  return posts;
}

const fromFrame = (data: unknown, source: Window | null = frame()!.contentWindow) =>
  act(async () => void window.dispatchEvent(new MessageEvent('message', { data, source })));

describe('a compiled artifact card', () => {
  it('compiles a React artifact and sends the result to the same sandboxed frame HTML uses', async () => {
    compile.mockResolvedValue({ ok: true, html: '<p>compiled</p>' });
    await renderCard(component);

    expect(compile).toHaveBeenCalledWith({ type: 'react', content: component.content });
    expect(frame()?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame()?.getAttribute('src')).toBe('b4m-artifact://sandbox/');
    expect(frame()?.title).toBe('Counter');
    const posts = recordPosts();
    act(() => void frame()!.dispatchEvent(new Event('load')));
    expect(posts).toHaveBeenCalledWith({ type: 'artifact-html', content: '<p>compiled</p>' }, '*');
    expect(byTestId('chat-artifact-error')).toBeNull();
    expect(byTestId('artifact-publish-open-btn')).not.toBeNull();
  });

  it('sends a chart its colors, and new ones when the theme changes without reloading it', async () => {
    compile.mockResolvedValue({ ok: true, html: '<p>chart</p>' });
    await renderCard(chart);
    const posts = recordPosts();
    const before = frame();
    act(() => void frame()!.dispatchEvent(new Event('load')));
    expect(posts).toHaveBeenLastCalledWith(
      { type: 'artifact-html', content: '<p>chart</p>', palette: CHART_PALETTES.light },
      '*'
    );

    await act(async () => setMode('dark'));

    expect(posts).toHaveBeenLastCalledWith({ type: 'artifact-theme', palette: CHART_PALETTES.dark }, '*');
    expect(frame()).toBe(before);
    expect(compile).toHaveBeenCalledTimes(1);
  });

  it('sends the current colors when the theme changed before the frame was ready', async () => {
    compile.mockResolvedValue({ ok: true, html: '<p>chart</p>' });
    await renderCard(chart);
    const posts = recordPosts();
    await act(async () => setMode('dark'));

    await fromFrame({ type: 'artifact-sandbox-ready' });

    expect(posts).toHaveBeenCalledTimes(1);
    expect(posts).toHaveBeenCalledWith(expect.objectContaining({ palette: CHART_PALETTES.dark }), '*');
  });

  it('says it is preparing only once the compile is slow enough to notice', async () => {
    let finish!: (result: ArtifactCompileResult) => void;
    compile.mockReturnValue(new Promise(resolve => (finish = resolve)));
    await renderCard(component);
    expect(byTestId('chat-artifact-preparing')).toBeNull();

    await act(async () => vi.advanceTimersByTime(100));
    expect(byTestId('chat-artifact-preparing')?.textContent).toBe('Preparing preview...');

    await act(async () => finish({ ok: true, html: '<p>x</p>' }));
    expect(byTestId('chat-artifact-preparing')).toBeNull();
    expect(frame()).not.toBeNull();
  });

  it('shows a compile error as an alert, with the source open and nothing to share', async () => {
    compile.mockResolvedValue({ ok: false, kind: 'compile', message: 'Unexpected token (2:14)' });
    await renderCard(component);

    expect(errorText()).toBe('This component could not be compiled: Unexpected token (2:14)');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain(component.content);
    expect(frame()).toBeNull();
    expect(byTestId('artifact-publish-open-btn')).toBeNull();
  });

  it('shows what stopped a component, as text and cut short', async () => {
    compile.mockResolvedValue({ ok: true, html: '<p>x</p>' });
    await renderCard(component);

    await fromFrame({ type: 'artifact-error', message: `<img src=x> ${'y'.repeat(500)}` });

    expect(errorText()).toBe(`This component stopped with an error: <img src=x> ${'y'.repeat(188)}`);
    expect(container.querySelector('img')).toBeNull();
    expect(frame()).toBeNull();
  });

  it('hears errors from its own frame only', async () => {
    compile.mockResolvedValue({ ok: true, html: '<p>x</p>' });
    await renderCard(component);

    await fromFrame({ type: 'artifact-error', message: 'elsewhere' }, window);
    await fromFrame({ type: 'artifact-error', message: 42 });

    expect(errorText()).toBeUndefined();
    expect(frame()).not.toBeNull();
  });

  it('tries again when the content changes after a failure', async () => {
    compile.mockResolvedValueOnce({ ok: false, kind: 'chart', message: 'Missing chartType or data' });
    await renderCard(chart);
    expect(errorText()).toBe('This chart could not be drawn: Missing chartType or data');

    compile.mockResolvedValueOnce({ ok: true, html: '<p>chart</p>' });
    await renderCard({ ...chart, content: '{}' });

    expect(errorText()).toBeUndefined();
    expect(frame()).not.toBeNull();
  });

  it('reports a bridge that refuses the call', async () => {
    compile.mockRejectedValue(new Error('no handler'));
    await renderCard(component);
    expect(errorText()).toBe('This component could not be compiled: no handler');
  });
});

describe('compileFailureNote', () => {
  it('lists every module the bundler accepts', () => {
    const note = compileFailureNote({ kind: 'import', message: '', module: 'axios' });
    expect(note).toContain('imports "axios"');
    const listed = /Available: (.+)\.$/.exec(note)?.[1].split(', ');
    expect(listed).toEqual(expect.arrayContaining(['react', 'recharts', 'lucide-react']));
    for (const name of PUBLISH_SUPPORTED_DEPENDENCIES) {
      if (!/^react(-dom|\/)/.test(name)) expect(listed).toContain(name);
    }
  });

  it('says when the time limit was reached', () => {
    expect(compileFailureNote({ kind: 'timeout', message: '' })).toBe('This component took too long to prepare.');
  });
});
