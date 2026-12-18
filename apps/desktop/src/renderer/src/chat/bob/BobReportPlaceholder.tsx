import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { BobRun } from '@shared/bob';
import { ReplyMarkdown } from '../markdown/ReplyMarkdown';
import { siteHost } from './siteHost';

/** A settled run's report as plain Markdown, until the full report view replaces it. */
export function BobReportPlaceholder({ run, onStartOver }: { run: BobRun; onStartOver: () => void }) {
  return (
    <Stack spacing={2} sx={{ maxWidth: '48rem', mx: 'auto', width: '100%' }} data-testid="bob-report">
      <Stack direction="row" alignItems="center" spacing={1}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography level="body-xs" textColor="text.tertiary">
            Report
          </Typography>
          <Typography level="title-lg" sx={{ overflowWrap: 'anywhere' }}>
            {siteHost(run.url)}
          </Typography>
        </Box>
        <Button size="sm" variant="outlined" color="neutral" onClick={onStartOver} data-testid="bob-start-over-btn">
          Read another site
        </Button>
      </Stack>
      {run.reportMarkdown ? (
        <Box sx={{ fontSize: 'sm', wordBreak: 'break-word' }} data-testid="bob-report-markdown">
          <ReplyMarkdown text={run.reportMarkdown} />
        </Box>
      ) : (
        <Typography level="body-sm" textColor="text.tertiary" data-testid="bob-report-empty">
          This report has no text to show.
        </Typography>
      )}
    </Stack>
  );
}
