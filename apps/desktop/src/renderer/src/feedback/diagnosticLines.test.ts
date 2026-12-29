import { describe, expect, it } from 'vitest';
import type { FeedbackDiagnosticEntry } from '@bike4mind/common';
import { diagnosticLines } from './diagnosticLines';

const at = (time: string) => new Date(`2026-01-02T${time}`).getTime();

const entries: FeedbackDiagnosticEntry[] = [
  { kind: 'failed_request', at: at('14:00:01'), method: 'POST', route: '/api/x', status: 502, requestId: 'req-1' },
  { kind: 'unhandled_rejection', at: at('14:01:00'), message: 'lost' },
  { kind: 'app_error', at: at('14:02:11'), message: 'spawn error: could not start in ~/p' },
  { kind: 'context', at: at('14:03:00'), message: 'app_version: 1.8.0' },
  { kind: 'context', at: at('14:03:00'), message: 'os: macOS 15.2 arm64' },
];

describe('diagnosticLines', () => {
  it('lists the context, then errors newest first, with every posted field in its line', () => {
    expect(diagnosticLines(entries, false)).toEqual([
      'app_version  1.8.0',
      'os           macOS 15.2 arm64',
      '14:02:11 spawn error: could not start in ~/p',
      '14:01:00 unhandled rejection: lost',
      '14:00:01 failed request: POST /api/x -> 502 (request req-1)',
    ]);
  });

  it('puts the reported error first', () => {
    expect(diagnosticLines(entries, true).slice(0, 2)).toEqual([
      '14:02:11 spawn error: could not start in ~/p',
      'app_version  1.8.0',
    ]);
  });

  it('shows the request an app error came from, and a request that got no answer', () => {
    expect(
      diagnosticLines(
        [
          { kind: 'failed_request', at: at('14:00:00'), method: 'GET', route: '/api/y' },
          { kind: 'app_error', at: at('14:00:01'), message: 'boom', method: 'GET', route: '/api/x', status: 500 },
        ],
        false
      )
    ).toEqual(['14:00:01 boom: GET /api/x -> 500', '14:00:00 failed request: GET /api/y']);
  });
});
