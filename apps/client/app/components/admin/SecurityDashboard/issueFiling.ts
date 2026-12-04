import type { IssueFilingRun, IssueFilingStatus } from '@client/app/hooks/data/admin';
import type { SecurityScan } from '../securityDashboardSearch';

type Threshold = IssueFilingStatus['severityThreshold'];
export type SeverityCounts = Partial<Record<'critical' | 'high' | 'medium' | 'low', number>>;

/**
 * The scan source each scan's findings are published under by the security-dashboard ingest
 * routes. Cloud baseline and Prowler both publish as 'cloud'.
 */
export const FILING_SOURCE_BY_SCAN: Readonly<Record<SecurityScan, string>> = {
  web: 'web-owasp',
  cloud: 'cloud',
  prowler: 'cloud',
  'active-defense': 'active-defense',
};

/** Active defense P0-P3 on the published scale; must match SEVERITY_TO_TRIAGE in attack-simulation-ingest.ts. */
export const ACTIVE_DEFENSE_SEVERITY = { P0: 'critical', P1: 'high', P2: 'medium', P3: 'low' } as const;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

export const countAtOrAbove = (counts: SeverityCounts, threshold: Threshold): number =>
  (counts.critical ?? 0) + (threshold === 'high' ? (counts.high ?? 0) : 0);

/** "High and above, up to 20 issues per scan". */
export const filingScope = (status: Pick<IssueFilingStatus, 'severityThreshold' | 'maxIssuesPerScan'>) =>
  `${status.severityThreshold === 'critical' ? 'Critical only' : 'High and above'}, up to ${plural(status.maxIssuesPerScan, 'issue')} per scan`;

/** "7 findings at high or above aren't being filed." */
export const unfiledSentence = (count: number, threshold: Threshold) =>
  `${plural(count, 'finding')} at ${threshold === 'critical' ? 'critical' : 'high or above'} ${count === 1 ? "isn't" : "aren't"} being filed.`;

/** Filing is on but has no connection, or its repository check failed. */
export const filingBlocked = ({ github }: IssueFilingStatus): boolean =>
  !github.connected || github.check?.ok === false;

export const openIssuesUrl = (repo: string) =>
  `https://github.com/${repo.split('/').map(encodeURIComponent).join('/')}/issues?q=is%3Aissue+is%3Aopen+label%3Aauto-triage`;

const SKIP_REASONS: Readonly<Record<string, string>> = {
  invalid_config: 'the saved configuration is invalid',
  no_github_connection: 'there is no GitHub connection',
  not_configured: 'no repository is set',
  not_allowed: "the repository is not in the connection's allowed repositories",
  not_found: 'the repository was not found',
  public: 'the repository is public',
  archived: 'the repository is archived',
  issues_disabled: 'issues are disabled on the repository',
};

const skipReason = (run: IssueFilingRun): string => {
  const reason = run.reason && Object.hasOwn(SKIP_REASONS, run.reason) ? SKIP_REASONS[run.reason] : run.reason;
  return reason || 'no reason was recorded';
};

/** "2 created", "1 closed": one entry per kind of issue change the run made. */
const issueChanges = ({ counts }: IssueFilingRun): string[] =>
  counts
    ? (['created', 'updated', 'reopened', 'closed'] as const)
        .filter(key => counts[key] > 0)
        .map(key => `${counts[key]} ${key}`)
    : [];

/** What a run did to issues, short enough for a table cell, e.g. "2 created, 1 closed" or "No issue changes". */
export function describeIssueOutcome(run: IssueFilingRun): string {
  if (run.status === 'failed') return 'Failed';
  if (run.status === 'skipped') {
    return run.reason === 'disabled' ? 'Not filed, filing is off' : `Skipped: ${skipReason(run)}`;
  }
  const changes = issueChanges(run);
  return `${run.dryRun ? 'Dry run: ' : ''}${changes.length > 0 ? changes.join(', ') : 'No issue changes'}`;
}

// Cloud baseline and Prowler publish under one source, so a run cannot be pinned on either.
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  'web-owasp': 'Website',
  cloud: 'Cloud scans',
  'active-defense': 'Active defense',
};

/** The scan a filing run belongs to, as the status line names it; an unknown source reads as is. */
export const filingSourceLabel = (source: string): string =>
  Object.hasOwn(SOURCE_LABELS, source) ? SOURCE_LABELS[source] : source;

/**
 * The status line's words for a run: `lead` says whether it filed ("Last filed") or only tried
 * ("Last attempt"), `outcome` how it ended ("2 created, 1 closed", "no changes", "failed").
 */
export function describeLastFiling(run: IssueFilingRun): { lead: string; outcome: string } {
  if (run.status === 'failed') return { lead: 'Last attempt', outcome: 'failed' };
  if (run.status === 'skipped') {
    return {
      lead: 'Last attempt',
      outcome: run.reason === 'disabled' ? 'not filed, filing is off' : `skipped, ${skipReason(run)}`,
    };
  }
  const changes = issueChanges(run);
  return {
    lead: run.dryRun ? 'Last dry run' : 'Last filed',
    outcome: changes.length > 0 ? changes.join(', ') : 'no changes',
  };
}

/** The newest filing run for a scan, or undefined when its source has none. */
export const latestFilingRun = (runs: readonly IssueFilingRun[], scan: SecurityScan): IssueFilingRun | undefined =>
  runs.find(run => run.scanSource === FILING_SOURCE_BY_SCAN[scan]);
