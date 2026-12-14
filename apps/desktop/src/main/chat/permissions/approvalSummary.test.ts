import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatToolApproval } from '@shared/chat';
import type { ApprovalLogEntry } from './ApprovalLog';
import { entryPatterns, formatApprovalSummary, readApprovalLog, summarizeApprovals } from './approvalSummary';

const entry = (
  overrides: Partial<Omit<ApprovalLogEntry, 'approval'>> & { approval?: Partial<ChatToolApproval> } = {}
): ApprovalLogEntry => ({
  ts: '2026-10-24T03:00:00.000Z',
  sessionId: 's1',
  mode: 'auto',
  tool: 'bash_execute',
  input: 'pnpm -s typecheck',
  ...overrides,
  approval: {
    outcome: 'allowed',
    decidedBy: { kind: 'mode', mode: 'auto' },
    asked: false,
    decidedAt: '2026-10-24T03:00:00.000Z',
    ...overrides.approval,
  },
});

const askedOverWeb = (input: string, patterns?: string[]): ApprovalLogEntry =>
  entry({
    input,
    project: '/Users/tester/dev/app',
    ...(patterns ? { patterns } : {}),
    approval: {
      asked: true,
      askedBecause: 'Asked because this reply read content from the web (web_fetch).',
      decidedBy: { kind: 'user', answer: 'always' },
      requestedAt: '2026-10-24T03:00:00.000Z',
      decidedAt: '2026-10-24T03:00:30.000Z',
    },
  });

describe('entryPatterns', () => {
  it('uses the recorded patterns, without the home folder', () => {
    expect(entryPatterns(entry({ patterns: ['/Users/tester/bin/x *', 'git commit *'] }), '/Users/tester')).toEqual([
      '~/bin/x *',
      'git commit *',
    ]);
  });

  it('falls back to the first words of each sub-command for older entries', () => {
    expect(entryPatterns(entry({ input: 'git status --short | head -20; pnpm -s test x' }))).toEqual([
      'git status *',
      'head *',
      'pnpm -s *',
    ]);
  });

  it('does not split inside quotes or take block keywords for programs', () => {
    expect(
      entryPatterns(entry({ input: 'for s in a b; do echo "$s"; node -e \'const a = 1; a | 2\'; done; X=1 make' }))
    ).toEqual(['for *', 'echo *', 'node *']);
  });

  it('never carries a non-shell input, which is a path or URL', () => {
    expect(entryPatterns(entry({ tool: 'web_fetch', input: 'https://example.com/secret?token=x' }))).toEqual([
      'web_fetch',
    ]);
  });
});

describe('summarizeApprovals', () => {
  const entries = [
    entry(),
    askedOverWeb('pnpm -s typecheck', ['pnpm typecheck *']),
    askedOverWeb('pnpm -s typecheck', ['pnpm typecheck *']),
    askedOverWeb('git push origin main', ['git push *']),
    entry({
      input: 'rm -rf build',
      approval: {
        asked: true,
        outcome: 'denied',
        decidedBy: { kind: 'user', answer: 'deny' },
        requestedAt: '2026-10-24T03:00:00.000Z',
        decidedAt: '2026-10-24T03:00:10.000Z',
      },
    }),
    entry({
      approval: { outcome: 'denied', decidedBy: { kind: 'system', reason: 'error', detail: 'ENAMETOOLONG' } },
    }),
  ];

  it('counts what asked, why, and how it was answered', () => {
    const summary = summarizeApprovals(entries);
    expect(summary).toMatchObject({ total: 6, asked: 4, askedAllowed: 3, askedDenied: 1 });
    expect(summary.waited).toEqual({ total: 100, median: 30 });
    expect(summary.reasons).toEqual([
      { reason: 'untrusted content (web_fetch)', count: 3 },
      { reason: "the tool's own check (outside folder, outbound, .env, ...) or ask mode", count: 1 },
    ]);
    expect(summary.deciders[0]).toEqual({ decider: 'user: always', count: 3 });
    expect(summary.refusals).toEqual([{ pattern: 'bash_execute: pnpm -s *', count: 1 }]);
  });

  it('counts a Full access stop under its own reason', () => {
    const summary = summarizeApprovals([
      entry({
        mode: 'full',
        approval: {
          asked: true,
          askedBecause:
            'Asked in Full access because: Could not read this command, so where it acts cannot be checked.',
        },
      }),
    ]);
    expect(summary.reasons).toEqual([{ reason: 'full access stop', count: 1 }]);
  });

  it('prefers the logged reason codes over the sentence', () => {
    const summary = summarizeApprovals([
      entry({
        askedFor: ['loop', 'unfollowable'],
        approval: {
          asked: true,
          askedBecause: 'Asked because the same call was repeated 3 times in a row.',
        },
      }),
      entry({ askedFor: ['ask-mode'], mode: 'ask', approval: { asked: true } }),
      entry({ askedFor: ['ask-mode'], mode: 'ask', approval: { asked: true } }),
    ]);
    expect(summary.reasons).toEqual([
      { reason: 'ask-mode', count: 2 },
      { reason: 'loop + unfollowable', count: 1 },
    ]);
  });

  it('counts a legacy line and a coded line for the same reason in one row', () => {
    const legacy = (askedBecause: string, mode: ApprovalLogEntry['mode'] = 'auto') =>
      entry({ mode, approval: { asked: true, askedBecause } });
    const summary = summarizeApprovals([
      legacy('Asked because the same call was repeated 3 times in a row.'),
      entry({ askedFor: ['loop'], approval: { asked: true } }),
      legacy('Asked because the conversation is in Ask mode, which asks before every call.', 'ask'),
      entry({ askedFor: ['ask-mode'], mode: 'ask', approval: { asked: true } }),
      legacy('Asked because of the rule Bash(rm:*).'),
      entry({ askedFor: ['ask-rule'], approval: { asked: true } }),
    ]);
    expect(summary.reasons).toEqual([
      { reason: 'ask-mode', count: 2 },
      { reason: 'ask-rule', count: 2 },
      { reason: 'loop', count: 2 },
    ]);
  });

  it('groups prompts by tool, pattern and project folder name, and picks the always-allowed ones', () => {
    const summary = summarizeApprovals(entries);
    expect(summary.prompted[0]).toEqual({
      tool: 'bash_execute',
      pattern: 'pnpm typecheck *',
      project: 'app',
      asked: 2,
      allowed: 2,
      denied: 0,
    });
    expect(summary.alwaysAllowed.map(row => row.pattern)).toEqual(['pnpm typecheck *']);
  });

  it('keeps a floor-held ask out of the candidate counts without dropping the row it shares', () => {
    const push = (
      askedFor: ApprovalLogEntry['askedFor'],
      outcome: 'allowed' | 'denied' = 'allowed'
    ): ApprovalLogEntry =>
      entry({
        ...askedOverWeb('git push', ['git push *']),
        askedFor,
        approval: { ...askedOverWeb('x').approval, outcome },
      });
    const summary = summarizeApprovals([push([]), push([]), push(['force-push'], 'denied')]);
    expect(summary.prompted[0]).toMatchObject({ pattern: 'git push *', asked: 3, allowed: 2, denied: 1 });
    expect(summary.alwaysAllowed).toEqual([
      { tool: 'bash_execute', pattern: 'git push *', project: 'app', asked: 2, allowed: 2, denied: 0 },
    ]);
    expect(summarizeApprovals([push([]), push(['force-push'])]).alwaysAllowed).toEqual([]);
  });

  it('formats a report with no full command, path or URL in it', () => {
    const report = formatApprovalSummary(summarizeApprovals(entries));
    expect(report).toContain('| bash_execute | `pnpm typecheck *` | app | 2 | 2 | 0 |');
    expect(report).not.toContain('origin main');
    expect(report).not.toContain('/Users/tester');
  });
});

describe('readApprovalLog', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'approval-summary-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('reads the rotated file first and skips malformed lines and missing files', async () => {
    const rotated = join(directory, 'approval-log.1.jsonl');
    const current = join(directory, 'approval-log.jsonl');
    await writeFile(rotated, `${JSON.stringify(entry({ ts: 'a' }))}\n{"cut short`);
    await writeFile(current, `${JSON.stringify(entry({ ts: 'b' }))}\n\n${JSON.stringify({ ts: 'c' })}\n`);
    const read = await readApprovalLog([rotated, current, join(directory, 'missing.jsonl')]);
    expect(read.map(item => item.ts)).toEqual(['a', 'b']);
  });

  it('in strict mode still skips a missing file but rejects on any other read error', async () => {
    const current = join(directory, 'approval-log.jsonl');
    await writeFile(current, `${JSON.stringify(entry({ ts: 'b' }))}\n`);
    const strictRead = await readApprovalLog([join(directory, 'missing.jsonl'), current], { strict: true });
    expect(strictRead.map(item => item.ts)).toEqual(['b']);
    // A directory in place of a file fails with EISDIR, which is not a missing file.
    await expect(readApprovalLog([directory], { strict: true })).rejects.toThrow();
    expect(await readApprovalLog([directory])).toEqual([]);
  });

  it('skips a line whose askedFor or reasonCodes is not a list of strings, and keeps the rest', async () => {
    const file = join(directory, 'approval-log.jsonl');
    const lines = [
      JSON.stringify(entry({ ts: 'ok', askedFor: ['loop'], reasonCodes: ['loop', 'outbound'] })),
      JSON.stringify({ ...entry({ ts: 'string-asked' }), askedFor: 'loop' }),
      JSON.stringify({ ...entry({ ts: 'number-in-list' }), askedFor: ['loop', 3] }),
      JSON.stringify({ ...entry({ ts: 'object-codes' }), reasonCodes: { 0: 'loop' } }),
      JSON.stringify(entry({ ts: 'none' })),
    ];
    await writeFile(file, lines.join('\n'));
    const read = await readApprovalLog([file]);
    expect(read.map(item => item.ts)).toEqual(['ok', 'none']);
    expect(() => summarizeApprovals(read)).not.toThrow();
  });

  it('reads a line that records a judge decision, and names that decider in the summary', async () => {
    const file = join(directory, 'approval-log.jsonl');
    const decidedBy = {
      kind: 'judge',
      model: 'a-model',
      risk: 'low',
      authorized: 'implied',
      reason: 'Part of the task.',
      ms: 800,
      cached: false,
    } as const;
    await writeFile(file, JSON.stringify(entry({ approval: { decidedBy } })));
    const read = await readApprovalLog([file]);
    expect(read).toHaveLength(1);
    expect(summarizeApprovals(read).deciders).toEqual([{ decider: 'judge: low/implied', count: 1 }]);
  });
});
