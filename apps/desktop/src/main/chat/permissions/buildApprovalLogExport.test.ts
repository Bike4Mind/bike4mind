import { describe, expect, it } from 'vitest';
import type { ApprovalLogExportOptions } from '@shared/approvalLogExport';
import type { ApprovalLogEntry } from './ApprovalLog';
import { buildApprovalLogExport } from './buildApprovalLogExport';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const options = (overrides: Partial<ApprovalLogExportOptions> = {}): ApprovalLogExportOptions => ({
  range: 'all',
  onlyAsked: false,
  includeDetails: false,
  asOf: NOW,
  ...overrides,
});

function entry(overrides: Partial<ApprovalLogEntry> = {}): ApprovalLogEntry {
  return {
    ts: '2026-12-10T11:00:00Z',
    sessionId: 'session-secret-id',
    sessionTitle: 'Quarterly numbers',
    mode: 'auto',
    project: '/Users/someone/private-project',
    tool: 'bash_execute',
    input: 'git push origin main',
    inputChars: 20,
    inputTruncated: true,
    patterns: ['git push *'],
    askedFor: ['outbound'],
    reasonCodes: ['outbound', 'unknown'],
    sandboxed: true,
    approval: {
      outcome: 'allowed',
      decidedBy: { kind: 'user', answer: 'once' },
      asked: true,
      askedBecause: 'internal reason text',
      decidedAt: '2026-12-10T11:00:05Z',
      coveredParts: { rule: [0], chat: [], mode: [] },
    },
    ...overrides,
  } as ApprovalLogEntry;
}

const lines = (text: string): Record<string, unknown>[] =>
  text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);

describe('buildApprovalLogExport allow-list', () => {
  it('exports exactly the default fields, with reason codes merged', () => {
    const { text } = buildApprovalLogExport([entry()], options());
    expect(lines(text)).toEqual([
      {
        ts: '2026-12-10T11:00:00Z',
        mode: 'auto',
        tool: 'bash_execute',
        reasonCodes: ['outbound', 'unknown'],
        asked: true,
        outcome: 'allowed',
        patterns: ['git push *'],
      },
    ]);
  });

  it('exports the app version by default and omits it for an entry logged without one', () => {
    const stamped = entry({ appVersion: '0.9.0-canary.12' });
    const { records, text } = buildApprovalLogExport([stamped, entry()], options());
    expect(records[0].appVersion).toBe('0.9.0-canary.12');
    expect(lines(text)[0].appVersion).toBe('0.9.0-canary.12');
    expect(records[1]).not.toHaveProperty('appVersion');
    expect(text.split('\n')[1]).not.toContain('appVersion');
  });

  it('exports a refused entry with the default fields only', () => {
    const refused = entry({ approval: { ...entry().approval, outcome: 'refused', asked: false } });
    const { records, text } = buildApprovalLogExport([refused], options());
    expect(records[0]?.outcome).toBe('refused');
    expect(lines(text)).toEqual([
      {
        ts: '2026-12-10T11:00:00Z',
        mode: 'auto',
        tool: 'bash_execute',
        reasonCodes: ['outbound', 'unknown'],
        asked: false,
        outcome: 'refused',
        patterns: ['git push *'],
      },
    ]);
  });

  it('leaves out the chat title and command text unless opted in', () => {
    const off = buildApprovalLogExport([entry()], options());
    expect(off.text).not.toContain('Quarterly numbers');
    expect(off.text).not.toContain('git push origin main');
    expect(off.chatsNamed).toBe(0);

    const on = buildApprovalLogExport([entry()], options({ includeDetails: true }));
    expect(lines(on.text)[0]).toMatchObject({ sessionTitle: 'Quarterly numbers', input: 'git push origin main' });
    expect(on.chatsNamed).toBe(1);
  });

  it('counts distinct chats named, not calls', () => {
    const calls = [
      entry({ sessionId: 'a', sessionTitle: 'Release prep' }),
      entry({ sessionId: 'a', sessionTitle: 'Release prep' }),
      entry({ sessionId: 'b', sessionTitle: 'Other' }),
    ];
    expect(buildApprovalLogExport(calls, options({ includeDetails: true })).chatsNamed).toBe(2);
  });

  it.each(['24h', '7d', '30d', 'all'] as const)('never includes a call after asOf (range %s)', range => {
    const later = entry({ ts: new Date(NOW + 1000).toISOString() });
    const atInstant = entry({ ts: new Date(NOW).toISOString() });
    expect(buildApprovalLogExport([later, atInstant], options({ range })).records).toHaveLength(1);
  });

  it.each([false, true])(
    'never exports the excluded fields (includeDetails %s), nor an unknown extra field',
    includeDetails => {
      const withExtras = {
        ...entry(),
        judge: { verdict: 'ask' },
        judgeShadow: { verdict: 'allow' },
        mcpHints: { readOnlyHint: true },
        sandboxRoute: 'network',
        surpriseField: 'surprise-value',
      } as unknown as ApprovalLogEntry;
      const { text } = buildApprovalLogExport(
        [withExtras],
        options({ includeDetails, sessionId: 'session-secret-id' })
      );
      for (const forbidden of [
        'session-secret-id',
        'private-project',
        'mcpHints',
        'judge',
        'sandboxRoute',
        'inputChars',
        'inputTruncated',
        'decidedBy',
        'askedBecause',
        'internal reason text',
        'coveredParts',
        'surprise',
        'sandboxed',
      ]) {
        expect(text).not.toContain(forbidden);
      }
      const keys = Object.keys(lines(text)[0] ?? {});
      const allowed = ['ts', 'mode', 'tool', 'reasonCodes', 'asked', 'outcome', 'patterns'];
      expect(keys.filter(key => !allowed.includes(key)).sort()).toEqual(
        includeDetails ? ['input', 'sessionTitle'] : []
      );
    }
  );
});

describe('buildApprovalLogExport redaction', () => {
  it('redacts a secret in a pattern that was stored unredacted', () => {
    const { text } = buildApprovalLogExport(
      [
        entry({
          patterns: ['curl -H "Authorization: Bearer abcdef1234567890" *', 'export API_KEY=sk-live-1234567890abcdef *'],
        }),
      ],
      options()
    );
    expect(text).not.toContain('abcdef1234567890');
    expect(text).not.toContain('sk-live-1234567890abcdef');
    expect(text).toContain('[redacted]');
  });

  it('redacts a secret in the command text again when opted in', () => {
    const { text } = buildApprovalLogExport(
      [entry({ input: 'deploy --token=supersecretvalue123' })],
      options({ includeDetails: true })
    );
    expect(text).not.toContain('supersecretvalue123');
  });
});

describe('buildApprovalLogExport filters', () => {
  it('includes an entry exactly at the range boundary and excludes one just before it', () => {
    const atBoundary = entry({ ts: new Date(NOW - 7 * DAY).toISOString(), tool: 'at-boundary' });
    const justBefore = entry({ ts: new Date(NOW - 7 * DAY - 1).toISOString(), tool: 'just-before' });
    const recent = entry({ ts: new Date(NOW - HOUR).toISOString(), tool: 'recent' });
    const { records } = buildApprovalLogExport([justBefore, atBoundary, recent], options({ range: '7d' }));
    expect(records.map(record => record.tool)).toEqual(['at-boundary', 'recent']);
  });

  it.each([
    ['24h', DAY],
    ['30d', 30 * DAY],
  ] as const)('applies the %s window', (range, span) => {
    const inside = entry({ ts: new Date(NOW - span).toISOString(), tool: 'inside' });
    const outside = entry({ ts: new Date(NOW - span - 1).toISOString(), tool: 'outside' });
    expect(buildApprovalLogExport([inside, outside], options({ range })).records.map(r => r.tool)).toEqual(['inside']);
  });

  it('keeps every entry for all time, including an old one', () => {
    const old = entry({ ts: '2020-01-01T00:00:00Z' });
    expect(buildApprovalLogExport([old], options({ range: 'all' })).records).toHaveLength(1);
  });

  it('drops an entry whose time cannot be read from a bounded range', () => {
    expect(buildApprovalLogExport([entry({ ts: 'not a date' })], options({ range: '7d' })).records).toHaveLength(0);
  });

  it('keeps only calls that asked when onlyAsked is on', () => {
    const asked = entry({ tool: 'asked' });
    const silent = entry({ tool: 'silent', approval: { ...entry().approval, asked: false } });
    expect(buildApprovalLogExport([asked, silent], options({ onlyAsked: true })).records.map(r => r.tool)).toEqual([
      'asked',
    ]);
    expect(buildApprovalLogExport([asked, silent], options({ onlyAsked: false })).records).toHaveLength(2);
  });

  it('filters to the current chat without exporting its id', () => {
    const mine = entry({ sessionId: 'chat-a', tool: 'mine' });
    const other = entry({ sessionId: 'chat-b', tool: 'other' });
    const built = buildApprovalLogExport([mine, other], options({ sessionId: 'chat-a' }));
    expect(built.records.map(record => record.tool)).toEqual(['mine']);
    expect(built.text).not.toContain('chat-a');
  });

  it('is empty, with no text, when nothing matches', () => {
    expect(buildApprovalLogExport([], options())).toEqual({ records: [], text: '', chatsNamed: 0 });
  });
});
