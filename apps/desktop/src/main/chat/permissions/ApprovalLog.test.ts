import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatToolApproval } from '@shared/chat';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalLog, describeToolInput, summarizeToolInput, type ApprovalLogEntry } from './ApprovalLog';

const renameFailure = vi.hoisted(() => ({ code: undefined as string | undefined }));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: (...args: Parameters<typeof actual.rename>) =>
      renameFailure.code
        ? Promise.reject(Object.assign(new Error(renameFailure.code), { code: renameFailure.code }))
        : actual.rename(...args),
  };
});

const approval: ChatToolApproval = {
  outcome: 'allowed',
  decidedBy: { kind: 'mode', mode: 'auto' },
  asked: false,
  decidedAt: '2026-10-22T00:00:00.000Z',
};

function entry(overrides: Partial<ApprovalLogEntry> = {}): ApprovalLogEntry {
  return {
    ts: approval.decidedAt,
    sessionId: 'session-a',
    sessionTitle: 'A chat',
    mode: 'auto',
    tool: 'bash_execute',
    input: 'git status',
    approval,
    ...overrides,
  };
}

async function lines(path: string): Promise<unknown[]> {
  const text = await readFile(path, 'utf8');
  return text
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as unknown);
}

describe('ApprovalLog', () => {
  it('appends one JSON line per decision, readable only by the user', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-approval-log-')), 'approval-log.jsonl');
    const log = new ApprovalLog(path, vi.fn());

    await log.append(entry());
    await log.append(entry({ sessionId: 'session-b', input: 'ls' }));

    const written = await lines(path);
    expect(written).toEqual([entry(), entry({ sessionId: 'session-b', input: 'ls' })]);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('stamps the app version on every decision it writes', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-approval-log-')), 'approval-log.jsonl');
    const log = new ApprovalLog(path, vi.fn(), undefined, '0.9.0-canary.12');

    await log.append(entry());
    await log.append(entry({ sessionId: 'session-b' }));

    const written = await lines(path);
    expect(written).toEqual([
      entry({ appVersion: '0.9.0-canary.12' }),
      entry({ sessionId: 'session-b', appVersion: '0.9.0-canary.12' }),
    ]);
  });

  it('writes no appVersion when none was given, and reads an old entry without one', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-approval-log-')), 'approval-log.jsonl');
    const log = new ApprovalLog(path, vi.fn());

    await log.append(entry());

    expect(await lines(path)).toEqual([entry()]);
    expect(await lines(path)).not.toContainEqual(expect.objectContaining({ appVersion: expect.anything() }));
  });

  it('rotates to one previous file once the size cap would be passed', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-approval-log-')), 'approval-log.jsonl');
    const lineBytes = Buffer.byteLength(`${JSON.stringify(entry())}\n`);
    const log = new ApprovalLog(path, vi.fn(), lineBytes * 2);

    await Promise.all([log.append(entry({ input: 'one' })), log.append(entry({ input: 'two' }))]);
    await log.append(entry({ input: 'thr' }));
    await log.append(entry({ input: 'fou' }));
    await log.append(entry({ input: 'fiv' }));

    expect(log.rotatedPath).toBe(path.replace(/\.jsonl$/, '.1.jsonl'));
    expect((await lines(path)).map(line => (line as ApprovalLogEntry).input)).toEqual(['fiv']);
    expect((await lines(log.rotatedPath)).map(line => (line as ApprovalLogEntry).input)).toEqual(['thr', 'fou']);
  });

  it('keeps appending when the rotation is blocked, and warns on any other rename failure', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-approval-log-')), 'approval-log.jsonl');
    const lineBytes = Buffer.byteLength(`${JSON.stringify(entry())}\n`);
    const warn = vi.fn();
    const log = new ApprovalLog(path, warn, lineBytes);

    try {
      renameFailure.code = 'EBUSY';
      await log.append(entry({ input: 'one' }));
      await log.append(entry({ input: 'two' }));
      expect((await lines(path)).map(line => (line as ApprovalLogEntry).input)).toEqual(['one', 'two']);
      expect(warn).not.toHaveBeenCalled();

      renameFailure.code = 'EIO';
      await log.append(entry({ input: 'thr' }));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not write the approval log'));
    } finally {
      renameFailure.code = undefined;
    }
  });

  it('warns instead of throwing when the file cannot be written', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'b4m-approval-log-'));
    // A directory where the file should be: every append fails.
    const path = join(directory, 'approval-log.jsonl');
    await mkdir(path);
    const warn = vi.fn();
    const log = new ApprovalLog(path, warn);

    await expect(log.append(entry())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not write the approval log'));

    // A failed write does not wedge the chain for the next one.
    await expect(log.append(entry())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('summarizeToolInput', () => {
  it('names the command or path rather than dumping the arguments', () => {
    expect(summarizeToolInput({ command: 'git status', cwd: '/x' })).toBe('git status');
    expect(summarizeToolInput({ path: '/x/notes.txt', content: 'secret body' })).toBe('/x/notes.txt');
    expect(summarizeToolInput({ query: 'q' })).toBe('{"query":"q"}');
  });

  it('masks a bearer token, since the log outlives the conversation', () => {
    const summary = summarizeToolInput({ command: 'curl -H "Authorization: Bearer sk-ant-api03-abcdefgh" https://x' });
    expect(summary).not.toContain('sk-ant-api03-abcdefgh');
    expect(summary).toContain('[redacted]');
  });

  it('caps a long input', () => {
    const summary = summarizeToolInput({ command: 'ab '.repeat(2000) });
    expect(summary).toHaveLength(4003);
    expect(summary.endsWith('...')).toBe(true);
  });

  it('keeps a command of a few thousand characters whole', () => {
    const command = 'ab '.repeat(700).trim();
    expect(summarizeToolInput({ command })).toBe(command);
  });
});

describe('describeToolInput', () => {
  it('records the length of a whole input and does not mark it truncated', () => {
    expect(describeToolInput({ command: 'git status' })).toEqual({ input: 'git status', inputChars: 10 });
  });

  it('marks a capped input and keeps its full redacted length', () => {
    const described = describeToolInput({ command: 'ab '.repeat(2000) });
    expect(described.inputTruncated).toBe(true);
    expect(described.inputChars).toBe(6000);
    expect(described.input).toHaveLength(4003);
  });

  it('measures the redacted text, never the raw secret', () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';
    const described = describeToolInput({ command: `curl -H "Authorization: Bearer ${secret}" https://x` });
    expect(described.input).not.toContain(secret);
    expect(described.inputChars).toBe(described.input.length);
  });
});

describe('the sandbox-run line', () => {
  it('is written beside the decision, and readers of decisions skip it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'b4m-approval-log-'));
    const file = join(directory, 'approvals.jsonl');
    const log = new ApprovalLog(file, () => undefined);
    await log.append(entry({ callId: 'c1', sandboxed: true }));
    await log.appendSandboxRun({
      ts: approval.decidedAt,
      event: 'sandbox-run',
      sessionId: 'session-a',
      callId: 'c1',
      tool: 'bash_execute',
      exitCode: 0,
      denialCount: 2,
      denialFolders: ['~/.cache/turbo'],
      durationMs: 40,
      unsandboxedRequested: false,
      keyHash: '0123456789abcdef',
    });

    const lines = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ event: 'sandbox-run', callId: 'c1', exitCode: 0, denialCount: 2 });
    // An entry written before these fields existed has none of them and is still an entry.
    const { readApprovalLog } = await import('./approvalSummary');
    const read = await readApprovalLog([file]);
    expect(read).toHaveLength(1);
    expect(read[0]).toMatchObject({ callId: 'c1' });
  });
});
