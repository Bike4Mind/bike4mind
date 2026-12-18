// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider } from '@mui/joy/styles';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ChatArtifact, ChatMessage, ChatToolCall, ChatWebPartsResult } from '@shared/chat';
import { ArtifactList } from './ArtifactCard';
import { ToolCallList } from './ToolCallList';
import { toolRowLabel } from './toolRows';
import {
  attachedFileMeta,
  generatedFileLabel,
  WebFileRow,
  WebFileTile,
  WebImagePlaceholder,
  WebMediaList,
} from './WebParts';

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

const AT = '2026-01-01T00:00:00.000Z';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'b4m');
});

async function render(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(<CssVarsProvider>{node}</CssVarsProvider>);
  });
}

function byTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

function stubBridge(result: ChatWebPartsResult) {
  const resolveWebParts = vi.fn(async () => result);
  const openWebPart = vi.fn(async () => true);
  Object.assign(window, { b4m: { claudeImport: { resolveWebParts, openWebPart } } });
  return { resolveWebParts, openWebPart };
}

function webCall(overrides: Partial<ChatToolCall>): ChatToolCall {
  return { id: 'bw-q1-t0', name: 'web_search', input: {}, status: 'done', ...overrides };
}

describe('web tool rows', () => {
  it('reads server steps from the web phrase table', () => {
    expect(toolRowLabel(webCall({ input: { query: 'SaaS pricing' } }))).toBe('Searched the web for "SaaS pricing"');
    expect(toolRowLabel(webCall({}))).toBe('Searched the web');
    expect(toolRowLabel(webCall({ status: 'error', error: 'x' }))).toBe('Could not search the web');
    expect(toolRowLabel(webCall({ status: 'running' }))).toBe('Searching the web...');
    expect(toolRowLabel(webCall({ name: 'image_generation' }))).toBe('Generated an image');
    expect(toolRowLabel(webCall({ name: 'image_generation', status: 'error' }))).toBe('Could not generate an image');
    expect(toolRowLabel(webCall({ name: 'file_read', input: { path: 'docs/pricing-v2.pdf' } }))).toBe(
      'Read pricing-v2.pdf'
    );
    expect(toolRowLabel(webCall({ name: 'deep_research' }))).toBe('Used Deep research');
  });

  it('leaves a local call with the same name on the local table', () => {
    expect(toolRowLabel({ ...webCall({ input: { query: 'x' } }), id: 'call_1' })).toBe('Searched the web: x');
  });

  it('says where an expanded web step ran', async () => {
    await render(
      <ToolCallList calls={[webCall({ input: { query: 'q' }, preview: '5 results' })]} onRespond={() => {}} />
    );
    const row = byTestId('chat-tool-row') as HTMLDetailsElement;
    act(() => {
      row.open = true;
      row.dispatchEvent(new Event('toggle'));
    });
    expect(byTestId('chat-tool-detail-web-origin')?.textContent).toBe('Ran on Bike4Mind web');
    expect(byTestId('chat-tool-detail-result')?.textContent).toBe('5 results');
    expect(byTestId('chat-tool-row-count')).toBeNull();
  });
});

describe('ArtifactList for a mirrored reply', () => {
  const writing: ChatArtifact = {
    id: 'q1-a0',
    type: 'html',
    mimeType: 'text/html',
    title: 'Per-seat price comparison',
    content: '',
    writing: true,
  };

  it('shows the header and Writing... while the artifact streams, never its markup', async () => {
    await render(<ArtifactList artifacts={[writing]} showPublish={false} />);
    expect(container.textContent).toContain('Per-seat price comparison');
    expect(byTestId('chat-artifact-writing')?.textContent).toBe('Writing...');
    expect(byTestId('chat-artifact-source')).toBeNull();
  });
});

describe('WebFileTile', () => {
  it('shows an attached document with its type and size', async () => {
    const onOpen = vi.fn();
    await render(
      <WebFileTile
        name="pricing-v2.pdf"
        mimeType="application/pdf"
        byteSize={219_000}
        available
        state="ready"
        onOpen={onOpen}
        onRetry={() => {}}
      />
    );
    expect(byTestId('web-file-meta')?.textContent).toBe('PDF - 214 KB');
    act(() => byTestId('web-file-tile')?.click());
    expect(onOpen).toHaveBeenCalled();
  });

  it('shows a file the web no longer has as unavailable and not clickable', async () => {
    const onOpen = vi.fn();
    await render(<WebFileTile name="gone.pdf" available={false} state="missing" onOpen={onOpen} onRetry={() => {}} />);
    const tile = byTestId('web-file-tile');
    expect(byTestId('web-file-meta')?.textContent).toBe('No longer available');
    expect(tile?.tagName).toBe('DIV');
    act(() => tile?.click());
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('labels files with no extension and generated files by kind', () => {
    expect(attachedFileMeta({ name: 'README' })).toBe('File');
    expect(generatedFileLabel('tiers.xlsx')).toBe('Spreadsheet');
    expect(generatedFileLabel('brief.docx')).toBe('Document');
    expect(generatedFileLabel('clip.mp4')).toBe('MP4');
  });
});

describe('WebImagePlaceholder', () => {
  it('draws each state with its copy and an accessible label', async () => {
    const onRetry = vi.fn();
    await render(<WebImagePlaceholder state="failed" onRetry={onRetry} />);
    expect(byTestId('web-image-failed')?.getAttribute('aria-label')).toBe('Could not load this image.');
    act(() => byTestId('web-image-retry-btn')?.click());
    expect(onRetry).toHaveBeenCalled();

    await render(<WebImagePlaceholder state="offline" onRetry={onRetry} />);
    expect(byTestId('web-image-offline')?.textContent).toContain('Image not downloaded. Reconnect to load it.');

    await render(<WebImagePlaceholder state="loading" onRetry={onRetry} />);
    expect(byTestId('web-image-loading')).not.toBeNull();
  });
});

describe('resolving a mirrored message when it is drawn', () => {
  const reply: ChatMessage = {
    id: 'bw-q1-r',
    role: 'assistant',
    content: 'Here',
    createdAt: AT,
    web: {
      questId: 'q1',
      media: [
        { key: 'a.png', kind: 'image', mimeType: 'image/png' },
        { key: 'tiers.xlsx', kind: 'file', mimeType: 'text/csv' },
      ],
    },
  };

  it('shows the downloaded image once main has it', async () => {
    const { resolveWebParts } = stubBridge({
      web: {
        questId: 'q1',
        media: [
          { key: 'a.png', kind: 'image', mimeType: 'image/png', mediaUrl: 'b4m-media://media/s1/x.png', byteLength: 3 },
          { key: 'tiers.xlsx', kind: 'file', mimeType: 'text/csv' },
        ],
      },
      failed: [],
      offline: false,
    });
    await render(<WebMediaList sessionId="s1" message={reply} caption="Hero image" />);
    expect(resolveWebParts).toHaveBeenCalledWith('s1', 'bw-q1-r', false);
    expect(byTestId('chat-media-image')?.querySelector('img')?.getAttribute('src')).toBe('b4m-media://media/s1/x.png');
    expect(byTestId('web-generated-file-download-btn')?.getAttribute('aria-label')).toBe('Download tiers.xlsx');
  });

  it('shows Try again for an image that could not be signed, and retries', async () => {
    const { resolveWebParts } = stubBridge({ web: reply.web!, failed: ['a.png'], offline: false });
    await render(<WebMediaList sessionId="s1" message={reply} caption="Hero image" />);
    expect(byTestId('web-image-failed')).not.toBeNull();
    await act(async () => byTestId('web-image-retry-btn')?.click());
    expect(resolveWebParts).toHaveBeenCalledTimes(2);
    // Try again skips main's failure backoff; the first view did not.
    expect(resolveWebParts.mock.calls.map(call => (call as unknown[])[2])).toEqual([false, true]);
  });

  it('shows the offline placeholder without asking main when there is no network', async () => {
    const { resolveWebParts } = stubBridge({ web: reply.web!, failed: [], offline: false });
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    await render(<WebMediaList sessionId="s1" message={reply} caption="Hero image" />);
    expect(resolveWebParts).not.toHaveBeenCalled();
    expect(byTestId('web-image-offline')).not.toBeNull();
  });

  it('shows the failed state, not an endless skeleton, when main has nothing for the message', async () => {
    stubBridge({ web: null, failed: [], offline: false });
    await render(<WebMediaList sessionId="s1" message={reply} caption="Hero image" />);
    expect(byTestId('web-image-loading')).toBeNull();
    expect(byTestId('web-image-failed')).not.toBeNull();
  });

  it('tries again when the network comes back', async () => {
    const { resolveWebParts } = stubBridge({ web: reply.web!, failed: [], offline: true });
    await render(<WebMediaList sessionId="s1" message={reply} caption="Hero image" />);
    expect(byTestId('web-image-offline')).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(resolveWebParts).toHaveBeenCalledTimes(2);
    expect((resolveWebParts.mock.calls[1] as unknown[])[2]).toBe(false);
  });

  it('asks main again when a new item arrives while one is still loading', async () => {
    const { resolveWebParts } = stubBridge({ web: reply.web!, failed: [], offline: false });
    const first: ChatMessage = {
      ...reply,
      web: { questId: 'q1', media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png' }] },
    };
    await render(<WebMediaList sessionId="s1" message={first} caption="Hero image" />);
    const second: ChatMessage = {
      ...first,
      web: { questId: 'q1', media: [...first.web!.media!, { key: 'b.png', kind: 'image', mimeType: 'image/png' }] },
    };
    await render(<WebMediaList sessionId="s1" message={second} caption="Hero image" />);
    expect(resolveWebParts).toHaveBeenCalledTimes(2);
  });

  it('does not ask main again for an image already downloaded', async () => {
    const { resolveWebParts } = stubBridge({ web: null, failed: [], offline: false });
    const downloaded: ChatMessage = {
      ...reply,
      web: {
        questId: 'q1',
        media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png', mediaUrl: 'b4m-media://m/x.png' }],
      },
    };
    await render(<WebMediaList sessionId="s1" message={downloaded} caption="Hero image" />);
    expect(resolveWebParts).not.toHaveBeenCalled();
    expect(byTestId('chat-media-image')).not.toBeNull();
  });

  it('names attached files on the prompt and opens a document in the browser', async () => {
    const { openWebPart } = stubBridge({
      web: { questId: 'q1', files: [{ id: 'f1', name: 'pricing.pdf', mimeType: 'application/pdf', byteSize: 2048 }] },
      failed: [],
      offline: false,
    });
    const prompt: ChatMessage = {
      id: 'bw-q1-p',
      role: 'user',
      content: 'Go',
      createdAt: AT,
      web: { questId: 'q1', files: [{ id: 'f1' }] },
    };
    await render(<WebFileRow sessionId="s1" message={prompt} />);
    expect(byTestId('web-file-name')?.textContent).toBe('pricing.pdf');
    act(() => byTestId('web-file-tile')?.click());
    expect(openWebPart).toHaveBeenCalledWith('s1', 'bw-q1-p', 'f1');
  });
});
