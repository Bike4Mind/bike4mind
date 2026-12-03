import { describe, expect, it } from 'vitest';
import type { IssueFilingRun, IssueFilingStatus } from '@client/app/hooks/data/admin';
import {
  countAtOrAbove,
  describeIssueOutcome,
  describeLastFiling,
  filingBlocked,
  filingScope,
  filingSourceLabel,
  latestFilingRun,
  openIssuesUrl,
  unfiledSentence,
} from './issueFiling';

const counts = { created: 0, updated: 0, reopened: 0, closed: 0, suppressed: 0, belowThreshold: 0, overCap: 0 };
const run = (overrides: Partial<IssueFilingRun> = {}): IssueFilingRun => ({
  scanSource: 'web-owasp',
  status: 'completed',
  dryRun: false,
  findingCount: 1,
  startedAt: '2026-11-17T10:00:00.000Z',
  ...overrides,
});

describe('describeIssueOutcome', () => {
  it('lists only the issue changes a run made', () => {
    expect(describeIssueOutcome(run({ counts: { ...counts, created: 2, closed: 1, suppressed: 3, overCap: 4 } }))).toBe(
      '2 created, 1 closed'
    );
    expect(describeIssueOutcome(run({ counts: { ...counts, updated: 1, reopened: 1 } }))).toBe('1 updated, 1 reopened');
  });

  it('says when a run changed no issues, and marks a dry run', () => {
    expect(describeIssueOutcome(run({ counts }))).toBe('No issue changes');
    expect(describeIssueOutcome(run())).toBe('No issue changes');
    expect(describeIssueOutcome(run({ dryRun: true, counts: { ...counts, created: 1 } }))).toBe('Dry run: 1 created');
  });

  it('keeps a failure short', () => {
    expect(describeIssueOutcome(run({ status: 'failed', error: 'a long provider error' }))).toBe('Failed');
  });

  it('says a run skipped because filing was off was not filed', () => {
    expect(describeIssueOutcome(run({ status: 'skipped', reason: 'disabled' }))).toBe('Not filed, filing is off');
  });

  it.each([
    ['invalid_config', 'Skipped: the saved configuration is invalid'],
    ['no_github_connection', 'Skipped: there is no GitHub connection'],
    ['not_configured', 'Skipped: no repository is set'],
    ['public', 'Skipped: the repository is public'],
    ['something_new', 'Skipped: something_new'],
    ['constructor', 'Skipped: constructor'],
    [undefined, 'Skipped: no reason was recorded'],
  ])('gives the skip reason %s in words', (reason, text) => {
    expect(describeIssueOutcome(run({ status: 'skipped', reason }))).toBe(text);
  });
});

describe('describeLastFiling', () => {
  it('says a completed run filed, with its changes or none', () => {
    expect(describeLastFiling(run({ counts: { ...counts, created: 2, closed: 1 } }))).toEqual({
      lead: 'Last filed',
      outcome: '2 created, 1 closed',
    });
    expect(describeLastFiling(run({ counts }))).toEqual({ lead: 'Last filed', outcome: 'no changes' });
  });

  it('keeps a dry run apart from a run that filed', () => {
    expect(describeLastFiling(run({ dryRun: true, counts: { ...counts, created: 1 } }))).toEqual({
      lead: 'Last dry run',
      outcome: '1 created',
    });
  });

  it('calls a failed or skipped run an attempt', () => {
    expect(describeLastFiling(run({ status: 'failed', error: 'a long provider error' }))).toEqual({
      lead: 'Last attempt',
      outcome: 'failed',
    });
    expect(describeLastFiling(run({ status: 'skipped', reason: 'disabled' }))).toEqual({
      lead: 'Last attempt',
      outcome: 'not filed, filing is off',
    });
    expect(describeLastFiling(run({ status: 'skipped', reason: 'archived' }))).toEqual({
      lead: 'Last attempt',
      outcome: 'skipped, the repository is archived',
    });
  });
});

describe('filingSourceLabel', () => {
  it('names the scan a source belongs to, and leaves an unknown source as is', () => {
    expect(filingSourceLabel('web-owasp')).toBe('Website');
    expect(filingSourceLabel('cloud')).toBe('Cloud scans');
    expect(filingSourceLabel('active-defense')).toBe('Active defense');
    expect(filingSourceLabel('something-new')).toBe('something-new');
    expect(filingSourceLabel('constructor')).toBe('constructor');
  });
});

describe('latestFilingRun', () => {
  const runs = [
    run({ scanSource: 'cloud', startedAt: '2026-11-17T12:00:00.000Z' }),
    run({ scanSource: 'web-owasp', startedAt: '2026-11-17T11:00:00.000Z' }),
    run({ scanSource: 'web-owasp', startedAt: '2026-11-17T10:00:00.000Z' }),
  ];

  it('picks the newest run of the scan source the scan files under', () => {
    expect(latestFilingRun(runs, 'web')?.startedAt).toBe('2026-11-17T11:00:00.000Z');
  });

  it('gives cloud baseline and Prowler the same run, since both file as cloud', () => {
    expect(latestFilingRun(runs, 'cloud')).toBe(runs[0]);
    expect(latestFilingRun(runs, 'prowler')).toBe(runs[0]);
  });

  it('returns undefined for a scan with no run', () => {
    expect(latestFilingRun(runs, 'active-defense')).toBeUndefined();
    expect(latestFilingRun([], 'web')).toBeUndefined();
  });
});

describe('countAtOrAbove', () => {
  it('counts critical alone or critical and high', () => {
    const severities = { critical: 1, high: 2, medium: 5 };
    expect(countAtOrAbove(severities, 'critical')).toBe(1);
    expect(countAtOrAbove(severities, 'high')).toBe(3);
    expect(countAtOrAbove({}, 'high')).toBe(0);
  });
});

describe('wording', () => {
  it('reads the scope and the unfiled sentence', () => {
    expect(filingScope({ severityThreshold: 'high', maxIssuesPerScan: 20 })).toBe(
      'High and above, up to 20 issues per scan'
    );
    expect(filingScope({ severityThreshold: 'critical', maxIssuesPerScan: 1 })).toBe(
      'Critical only, up to 1 issue per scan'
    );
    expect(unfiledSentence(7, 'high')).toBe("7 findings at high or above aren't being filed.");
    expect(unfiledSentence(1, 'critical')).toBe("1 finding at critical isn't being filed.");
  });

  it('links the open auto-triage issues of the repository, escaping each path segment', () => {
    expect(openIssuesUrl('acme/tracker')).toBe(
      'https://github.com/acme/tracker/issues?q=is%3Aissue+is%3Aopen+label%3Aauto-triage'
    );
    expect(openIssuesUrl('acme/a b?')).toBe(
      'https://github.com/acme/a%20b%3F/issues?q=is%3Aissue+is%3Aopen+label%3Aauto-triage'
    );
  });
});

describe('filingBlocked', () => {
  const status = (github: IssueFilingStatus['github']) => ({ github }) as IssueFilingStatus;

  it('is true without a connection or with a failed repository check', () => {
    expect(filingBlocked(status({ connected: false, repo: 'a/b', check: null }))).toBe(true);
    expect(filingBlocked(status({ connected: true, repo: 'a/b', check: { ok: false, reason: 'archived' } }))).toBe(
      true
    );
  });

  it('is false for a ready repository, or one whose check could not run', () => {
    expect(filingBlocked(status({ connected: true, repo: 'a/b', check: { ok: true } }))).toBe(false);
    expect(filingBlocked(status({ connected: true, repo: 'a/b', check: null, checkError: true }))).toBe(false);
  });
});
