import type { MouseEvent } from 'react';
import { Alert, Button, Link, Stack, Typography } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import type { IssueFilingStatus } from '@client/app/hooks/data/admin';
import { RelativeTime, StatusChip } from '../shared';
import {
  describeLastFiling,
  filingBlocked,
  filingScope,
  filingSourceLabel,
  openIssuesUrl,
  unfiledSentence,
} from './issueFiling';
import { ISSUE_FILING_PAGE_PATH } from './issueFilingPresence';

const TEST_ID = 'security-issue-filing-status';

/** Opens the Issue filing page in-app on a plain click; a modified click is left to the browser. */
function useOpenFilingPage() {
  const navigate = useNavigate();
  return (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void navigate({ href: ISSUE_FILING_PAGE_PATH });
  };
}

function SetUpButton() {
  const open = useOpenFilingPage();
  return (
    <Button
      component="a"
      href={ISSUE_FILING_PAGE_PATH}
      onClick={open}
      size="sm"
      variant="outlined"
      color="neutral"
      data-testid={`${TEST_ID}-setup-btn`}
    >
      Set up filing
    </Button>
  );
}

/**
 * One line above the scans table saying whether scan findings are filed as issues. Read-only: the
 * settings live on the Issue filing page. Renders nothing while the status loads, fails or is absent.
 * `unfiledCount` is the scans' findings at or above the threshold, null when no scan reports counts.
 */
export function IssueFilingStatusLine({
  status,
  unfiledCount,
}: {
  status: IssueFilingStatus | null | undefined;
  unfiledCount: number | null;
}) {
  const open = useOpenFilingPage();
  if (!status) return null;

  if (!status.enabled) {
    return (
      <Alert size="sm" color="warning" endDecorator={<SetUpButton />} data-testid={TEST_ID} data-state="off">
        Issue filing is off.
        {unfiledCount ? ` ${unfiledSentence(unfiledCount, status.severityThreshold)}` : ''}
      </Alert>
    );
  }

  if (filingBlocked(status)) {
    return (
      <Alert size="sm" color="danger" endDecorator={<SetUpButton />} data-testid={TEST_ID} data-state="blocked">
        Issue filing can&apos;t reach its repository.
      </Alert>
    );
  }

  const lastRun = status.recentRuns[0] ?? status.latestRunPerSource?.[0];
  const lastFiling = lastRun && describeLastFiling(lastRun);
  const repo = status.github.repo;
  return (
    <Alert
      size="sm"
      color="neutral"
      variant="soft"
      data-testid={TEST_ID}
      data-state="on"
      endDecorator={
        <Stack direction="row" gap={2} alignItems="center" flexWrap="wrap">
          {repo && (
            <Link
              href={openIssuesUrl(repo)}
              target="_blank"
              rel="noopener noreferrer"
              level="body-sm"
              data-testid={`${TEST_ID}-github-link`}
            >
              Open issues in GitHub
            </Link>
          )}
          <Link href={ISSUE_FILING_PAGE_PATH} onClick={open} level="body-sm" data-testid={`${TEST_ID}-manage-link`}>
            Manage
          </Link>
        </Stack>
      }
    >
      <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
        <StatusChip tone="good" label="Filing on" data-testid={`${TEST_ID}-on-chip`} />
        {status.dryRun && <StatusChip tone="warn" label="Dry run" data-testid={`${TEST_ID}-dry-run-chip`} />}
        <Typography level="body-sm" component="span" sx={{ color: 'admin.inkMuted' }}>
          {filingScope(status)}
        </Typography>
        {lastRun && lastFiling && (
          <Typography
            level="body-sm"
            component="span"
            sx={{ color: 'admin.inkMuted' }}
            data-testid={`${TEST_ID}-last-run`}
          >
            {lastFiling.lead}: {filingSourceLabel(lastRun.scanSource)}, <RelativeTime at={lastRun.startedAt} />,{' '}
            {lastFiling.outcome}
          </Typography>
        )}
      </Stack>
    </Alert>
  );
}
