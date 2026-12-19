// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatReplyExportResult } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { ExportReplyButton } from './ExportReplyButton';
import { useSessionCopy } from './useSessionCopy';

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

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let exportReply: ReturnType<typeof vi.fn<(sessionId: string, messageId: string) => Promise<ChatReplyExportResult>>>;
let revealExport: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>;

function Harness() {
  const { exportReply: run, toast } = useSessionCopy([]);
  return (
    <>
      <ExportReplyButton onExport={() => void run('s1', 'a1')} />
      {toast}
    </>
  );
}

const toast = () => document.querySelector<HTMLElement>('[data-testid="session-copy-toast"]');
const button = () => document.querySelector<HTMLElement>('[data-testid="chat-message-assistant-export-btn"]')!;

async function exportOnce() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <Harness />
      </CssVarsProvider>
    );
  });
  await act(async () => button().click());
}

beforeEach(() => {
  exportReply = vi.fn(async () => ({ saved: false }));
  revealExport = vi.fn(async () => undefined);
  Object.assign(window, { b4m: { chat: { exportReply, revealExport } } });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('ExportReplyButton with useSessionCopy', () => {
  it('is named Export reply and rides the hover reveal of the reply row', async () => {
    await exportOnce();
    expect(button().getAttribute('aria-label')).toBe('Export reply');
    expect(button().getAttribute('title')).toBe('Export reply');
    expect(button().classList.contains('b4m-message-copy')).toBe(true);
  });

  it('exports the reply it belongs to and offers to show the saved file', async () => {
    exportReply.mockResolvedValueOnce({ saved: true, path: '/Users/someone/Downloads/Alpha - reply.docx' });
    await exportOnce();
    expect(exportReply).toHaveBeenCalledWith('s1', 'a1');
    expect(toast()?.textContent).toContain('Saved "Alpha - reply.docx"');
    await act(async () => document.querySelector<HTMLElement>('[data-testid="session-export-reveal-btn"]')!.click());
    expect(revealExport).toHaveBeenCalledWith('/Users/someone/Downloads/Alpha - reply.docx');
  });

  it.each([
    ['docx', 'Word'],
    ['md', 'Markdown'],
  ] as const)('names the format of a failed %s write', async (failed, noun) => {
    exportReply.mockResolvedValueOnce({ saved: false, failed });
    await exportOnce();
    expect(toast()?.textContent).toBe(`Could not export the reply as ${noun}.`);
  });

  it('reports a rejected call as a failed Markdown export', async () => {
    exportReply.mockRejectedValueOnce(new Error('No assistant reply a1'));
    await exportOnce();
    expect(toast()?.textContent).toBe('Could not export the reply as Markdown.');
  });

  it('says nothing when the save dialog is cancelled', async () => {
    await exportOnce();
    expect(exportReply).toHaveBeenCalledTimes(1);
    expect(toast()).toBeNull();
  });
});
