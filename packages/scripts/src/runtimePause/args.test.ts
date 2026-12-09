import { describe, expect, it } from 'vitest';
import { parseRuntimePauseArgs } from './args';

const NOW = new Date('2026-12-03T10:00:00.000Z');
const parse = (args: string) => parseRuntimePauseArgs(args.split(' ').filter(Boolean), NOW);

describe('parseRuntimePauseArgs', () => {
  it('defaults to a dry run', () => {
    expect(parse('pause --stage dev --queue riskEvidence --reason maintenance')).toMatchObject({
      stage: 'dev',
      region: 'us-east-2',
      run: { command: 'pause', apply: false, reason: 'maintenance', selector: { queues: ['riskEvidence'] } },
    });
  });

  it('requires --stage', () => {
    expect(() => parse('status')).toThrow('--stage is required');
  });

  it('requires a selection for pause and resume', () => {
    expect(() => parse('resume --stage dev')).toThrow('Select something');
  });

  it('requires a reason for pause', () => {
    expect(() => parse('pause --stage dev --all-jobs')).toThrow('--reason is required');
  });

  it('requires --confirm-production to apply on production', () => {
    expect(() => parse('resume --stage production --all-jobs --apply')).toThrow('--confirm-production');
    expect(parse('resume --stage production --all-jobs --apply --confirm-production')).toMatchObject({
      run: { command: 'resume', apply: true },
    });
  });

  it('allows a production dry run without confirmation', () => {
    expect(parse('resume --stage production --all-jobs')).toMatchObject({ run: { apply: false } });
  });

  it('collects repeated selectors', () => {
    expect(parse('resume --stage dev --job a --job b --queue c')).toMatchObject({
      run: { selector: { jobs: ['a', 'b'], queues: ['c'], allQueues: false, allJobs: false } },
    });
  });

  it('rejects an unknown command', () => {
    expect(() => parse('stop --stage dev')).toThrow('Expected one command');
  });
});
