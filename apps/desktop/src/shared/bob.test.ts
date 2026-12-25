import { describe, expect, it } from 'vitest';
import { bobFullRunSchema, bobHistoryRowSchema, bobRunSchema } from './bob';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

const run = {
  runId: RUN_ID,
  url: 'https://acme.io',
  status: 'ok',
  createdAt: '2026-12-17T00:00:00.000Z',
  appPath: '/bob',
};
const full = { _id: RUN_ID, url: 'https://acme.io', status: 'ok' };
const row = {
  kind: 'run',
  runId: RUN_ID,
  url: 'https://acme.io',
  createdAt: '2026-12-17T00:00:00.000Z',
  favorite: false,
};
const comparisonRow = {
  ...row,
  kind: 'comparison',
  comparisonId: RUN_ID,
  you: 'a.io',
  them: 'b.io',
  youRunId: RUN_ID,
  themRunId: RUN_ID,
};

describe('signedIn on the Bob schemas', () => {
  it.each([
    ['bobRunSchema', bobRunSchema, run],
    ['bobFullRunSchema', bobFullRunSchema, full],
    ['bobHistoryRowSchema (run)', bobHistoryRowSchema, row],
    ['bobHistoryRowSchema (comparison)', bobHistoryRowSchema, comparisonRow],
  ])('%s parses when signedIn is missing, null or set', (_name, schema, base) => {
    expect(schema.safeParse(base).success).toBe(true);
    expect(schema.safeParse({ ...base, signedIn: null }).success).toBe(true);
    const parsed = schema.safeParse({ ...base, signedIn: true });
    expect(parsed.success && (parsed.data as { signedIn?: boolean | null }).signedIn).toBe(true);
  });
});
