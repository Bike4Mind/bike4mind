// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalLogExportOptions, ApprovalLogExportPreview } from '@shared/approvalLogExport';
import { ExportApprovalLogDialog } from './ExportApprovalLogDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const READY: ApprovalLogExportPreview = {
  ok: true,
  text: '{"ts":"2026-12-10T14:02:11Z","tool":"bash_execute"}\n',
  callCount: 1,
  chatsNamed: 0,
};

const theme = extendTheme({});
const byId = (id: string): HTMLElement | null => document.body.querySelector(`[data-testid="${id}"]`);
const settle = () => act(async () => {});

describe('ExportApprovalLogDialog', () => {
  let host: HTMLDivElement;
  let root: Root;
  let preview: ReturnType<typeof vi.fn<(options: ApprovalLogExportOptions) => Promise<ApprovalLogExportPreview>>>;
  let save: ReturnType<typeof vi.fn>;
  const onClose = vi.fn();
  const onSaved = vi.fn();

  const render = async (sessionId: string | null = null) => {
    await act(async () => {
      root.render(
        <CssVarsProvider theme={theme}>
          <ExportApprovalLogDialog open sessionId={sessionId} onClose={onClose} onSaved={onSaved} />
        </CssVarsProvider>
      );
    });
    await settle();
  };

  beforeEach(() => {
    onClose.mockReset();
    onSaved.mockReset();
    preview = vi.fn(async () => READY);
    save = vi.fn(async () => ({ ok: true, saved: true }));
    (window as unknown as { b4m: unknown }).b4m = {
      permissions: { previewApprovalLogExport: preview, saveApprovalLogExport: save },
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('opens with the defaults and shows the preview and its count', async () => {
    await render();
    expect(preview).toHaveBeenLastCalledWith(
      expect.objectContaining({ range: '7d', onlyAsked: true, includeDetails: false })
    );
    expect(byId('export-approval-log-preview-text')?.textContent).toBe(READY.ok ? READY.text : '');
    expect(byId('export-approval-log-count')?.textContent).toBe('(1 call)');
    expect(byId('export-approval-log-details-note')?.textContent).toBe(
      'Off by default. Turn on only if the maintainers ask.'
    );
    expect(byId('export-approval-log-chat-chip')).toBeNull();
    expect(byId('export-approval-log-save-btn')?.hasAttribute('disabled')).toBe(false);
  });

  it('shows a skeleton and disables Save while the preview loads', async () => {
    preview.mockReturnValue(new Promise(() => {}));
    await render();
    expect(byId('export-approval-log-loading')).not.toBeNull();
    expect(byId('export-approval-log-save-btn')?.hasAttribute('disabled')).toBe(true);
  });

  it('shows the empty message and disables Save when nothing matches', async () => {
    preview.mockResolvedValue({ ok: true, text: '', callCount: 0, chatsNamed: 0 });
    await render();
    expect(byId('export-approval-log-empty')?.textContent).toBe('No approval decisions match these filters.');
    expect(byId('export-approval-log-save-btn')?.hasAttribute('disabled')).toBe(true);
  });

  it('shows an inline error and keeps the dialog open when the log cannot be read', async () => {
    preview.mockResolvedValue({ ok: false, error: 'unreadable' });
    await render();
    expect(byId('export-approval-log-error')?.textContent).toBe('Could not read the approval log.');
    expect(byId('export-approval-log-save-btn')?.hasAttribute('disabled')).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('warns and re-previews with the opt-in on', async () => {
    await render();
    const checkbox = byId('export-approval-log-include-details') as HTMLInputElement;
    await act(async () => checkbox.click());
    await settle();
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ includeDetails: true }));
    expect(byId('export-approval-log-details-note')?.textContent).toBe(
      'Chat titles and commands will be included. Check the preview before saving.'
    );
  });

  it('scopes to the current chat, and Show all chats drops the filter', async () => {
    await render('chat-a');
    expect(byId('export-approval-log-chat-chip')?.textContent).toBe('Current chat only');
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'chat-a' }));
    await act(async () => byId('export-approval-log-all-chats-btn')?.click());
    await settle();
    expect(preview.mock.lastCall?.[0]).not.toHaveProperty('sessionId');
    expect(byId('export-approval-log-chat-chip')).toBeNull();
  });

  it('saves with the same options and instant the preview was built for, then reports saved', async () => {
    await render();
    const previewed = preview.mock.lastCall?.[0];
    await act(async () => byId('export-approval-log-save-btn')?.click());
    await settle();
    expect(save).toHaveBeenCalledWith(previewed);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('stays open and writes nothing further when the save dialog was cancelled', async () => {
    save.mockResolvedValue({ ok: true, saved: false });
    await render();
    await act(async () => byId('export-approval-log-save-btn')?.click());
    await settle();
    expect(onSaved).not.toHaveBeenCalled();
    expect(byId('export-approval-log-error')).toBeNull();
  });

  it('shows an inline error when the save fails', async () => {
    save.mockResolvedValue({ ok: false, error: 'save-failed' });
    await render();
    await act(async () => byId('export-approval-log-save-btn')?.click());
    await settle();
    expect(byId('export-approval-log-error')?.textContent).toBe('Could not save the file.');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('closes on Cancel', async () => {
    await render();
    await act(async () => byId('export-approval-log-cancel-btn')?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
