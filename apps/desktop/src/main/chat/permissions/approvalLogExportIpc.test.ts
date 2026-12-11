import { describe, expect, it, vi } from 'vitest';
import type {
  ApprovalLogExportOptions,
  ApprovalLogExportPreview,
  ApprovalLogExportSaveResult,
} from '@shared/approvalLogExport';
import { IPC_CHANNELS } from '@shared/ipc';
import type { ApprovalLogEntry } from './ApprovalLog';
import { registerApprovalLogExportIpc, type ApprovalLogExportDeps } from './approvalLogExportIpc';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const entries: ApprovalLogEntry[] = [
  {
    ts: '2026-12-10T11:00:00Z',
    sessionId: 'chat-a',
    sessionTitle: 'Private title',
    tool: 'bash_execute',
    input: 'git push origin main',
    patterns: ['git push *'],
    askedFor: ['outbound'],
    approval: {
      outcome: 'allowed',
      decidedBy: { kind: 'user', answer: 'once' },
      asked: true,
      decidedAt: '2026-12-10T11:00:05Z',
    },
  } as ApprovalLogEntry,
];

type Handler = (event: { sender: unknown }, ...args: unknown[]) => Promise<unknown>;

function setup(overrides: Partial<ApprovalLogExportDeps> = {}) {
  const handlers = new Map<string, Handler>();
  const deps: ApprovalLogExportDeps = {
    readEntries: async () => entries,
    pickSavePath: vi.fn(async () => '/tmp/out.jsonl'),
    writeFile: vi.fn(async () => {}),
    downloadsDirectory: () => '/downloads',
    now: () => new Date(NOW),
    ...overrides,
  };
  registerApprovalLogExportIpc({ handle: (channel, handler) => void handlers.set(channel, handler as Handler) }, deps);
  const call = (channel: string, options: unknown) => handlers.get(channel)!({ sender: {} }, options);
  return { deps, call };
}

const options = (overrides: Partial<ApprovalLogExportOptions> = {}): ApprovalLogExportOptions => ({
  range: '7d',
  onlyAsked: true,
  includeDetails: false,
  asOf: NOW,
  ...overrides,
});

describe('approval log export IPC', () => {
  it.each([false, true])('saves exactly the bytes the preview showed (includeDetails %s)', async includeDetails => {
    const { deps, call } = setup();
    const preview = (await call(
      IPC_CHANNELS.permissionsApprovalLogExportPreview,
      options({ includeDetails })
    )) as ApprovalLogExportPreview;
    const saved = (await call(
      IPC_CHANNELS.permissionsApprovalLogExportSave,
      options({ includeDetails })
    )) as ApprovalLogExportSaveResult;
    expect(preview.ok && preview.callCount).toBe(1);
    expect(saved).toEqual({ ok: true, saved: true });
    expect(deps.writeFile).toHaveBeenCalledWith('/tmp/out.jsonl', preview.ok ? preview.text : '');
  });

  it('does not save a call recorded after the preview was built', async () => {
    let log = entries;
    const { deps, call } = setup({ readEntries: async () => log });
    const opts = options({ range: 'all', onlyAsked: false });
    const preview = (await call(IPC_CHANNELS.permissionsApprovalLogExportPreview, opts)) as ApprovalLogExportPreview;
    log = [...entries, { ...entries[0], ts: new Date(NOW + 5000).toISOString() }];
    await call(IPC_CHANNELS.permissionsApprovalLogExportSave, opts);
    expect(deps.writeFile).toHaveBeenCalledWith('/tmp/out.jsonl', preview.ok ? preview.text : '');
  });

  it('names the save dialog and default file as specified', async () => {
    const { deps, call } = setup();
    await call(IPC_CHANNELS.permissionsApprovalLogExportSave, options());
    expect(deps.pickSavePath).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: 'Save approval log',
        defaultPath: '/downloads/approval-log-export-2026-12-10.jsonl',
      })
    );
  });

  it('writes nothing when the save dialog is cancelled', async () => {
    const { deps, call } = setup({ pickSavePath: vi.fn(async () => null) });
    expect(await call(IPC_CHANNELS.permissionsApprovalLogExportSave, options())).toEqual({ ok: true, saved: false });
    expect(deps.writeFile).not.toHaveBeenCalled();
  });

  it('reports an unreadable log and a failed save without throwing', async () => {
    const unreadable = setup({
      readEntries: async () => {
        throw new Error('EACCES');
      },
    });
    expect(await unreadable.call(IPC_CHANNELS.permissionsApprovalLogExportPreview, options())).toEqual({
      ok: false,
      error: 'unreadable',
    });
    expect(await unreadable.call(IPC_CHANNELS.permissionsApprovalLogExportSave, options())).toEqual({
      ok: false,
      error: 'unreadable',
    });

    const failing = setup({
      writeFile: async () => {
        throw new Error('disk full');
      },
    });
    expect(await failing.call(IPC_CHANNELS.permissionsApprovalLogExportSave, options())).toEqual({
      ok: false,
      error: 'save-failed',
    });
  });

  it('refuses options that do not parse', async () => {
    const { deps, call } = setup();
    expect(await call(IPC_CHANNELS.permissionsApprovalLogExportPreview, { range: 'forever' })).toEqual({
      ok: false,
      error: 'invalid',
    });
    expect(await call(IPC_CHANNELS.permissionsApprovalLogExportSave, null)).toEqual({ ok: false, error: 'invalid' });
    expect(deps.pickSavePath).not.toHaveBeenCalled();
  });
});
