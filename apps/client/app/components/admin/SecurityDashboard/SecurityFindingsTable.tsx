import { useState, type ReactNode } from 'react';
import { Box, Button, Drawer, Stack, Typography } from '@mui/joy';
import { DataTable, EmptyState, SectionCard } from '../shared';
import { SeverityPill } from './SeverityPills';

export type SecurityFindingRow = {
  id: string;
  title: string;
  severity: string;
  description: string;
  recommendation?: string;
  documentationUrl?: string;
};

/**
 * Drops markdown emphasis markers (bold, italic, inline code) so a scanner's summary reads as
 * plain text in a table cell. Italic markers are dropped only around whole words, so a wildcard
 * or a snake_case name keeps its characters.
 */
export const stripMarkdownEmphasis = (text: string): string =>
  text
    .replace(/\*\*(?=\S)(.+?)\*\*/g, '$1')
    .replace(/(^|[^\w_])__(?=\S)(.+?)__(?![\w_])/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/(^|[^\w*])\*(\w[^*\n]*\w|\w)\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w_])_(\w[^_\n]*\w|\w)_(?![\w_])/g, '$1$2');

const TWO_LINES = {
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
} as const;

export function SecurityFindingsTable<Row extends SecurityFindingRow>({
  rows,
  testId,
  renderDetail,
  onRetry,
  framed,
}: {
  rows: Row[];
  testId: string;
  renderDetail?(row: Row): ReactNode;
  onRetry(): void;
  /** `false` when the table is the body of a SectionCard, which then is its one surface. */
  framed?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const selected = rows.find(row => row.id === selectedId);
  return (
    <>
      <DataTable
        rows={rows}
        getRowId={row => row.id}
        label="Security findings"
        testId={testId}
        rowTestId={row => `${testId}-finding-${row.id}`}
        onRetry={onRetry}
        onRowActivate={row => setSelectedId(row.id)}
        framed={framed}
        empty={
          <EmptyState
            title="No findings reported"
            action={
              <Button variant="outlined" onClick={onRetry} data-testid={`${testId}-refresh-btn`}>
                Refresh findings
              </Button>
            }
          />
        }
        columns={[
          { id: 'title', label: 'Finding', width: '34%', render: row => row.title, sortValue: row => row.title },
          {
            id: 'severity',
            label: 'Severity',
            width: '7rem',
            render: row => <SeverityPill severity={row.severity} data-testid={`${testId}-severity-${row.id}`} />,
          },
          {
            id: 'summary',
            label: 'Summary',
            wrap: true,
            render: row => (
              <Box component="span" sx={TWO_LINES} data-testid={`${testId}-summary-${row.id}`}>
                {stripMarkdownEmphasis(row.description)}
              </Box>
            ),
          },
        ]}
      />
      <Drawer open={Boolean(selected)} onClose={() => setSelectedId(undefined)} anchor="right" size="md">
        {selected && (
          <Stack spacing={2} sx={{ p: 2, overflowY: 'auto' }} data-testid={`${testId}-detail`}>
            <Button variant="plain" onClick={() => setSelectedId(undefined)} data-testid={`${testId}-close-btn`}>
              Close finding
            </Button>
            <SectionCard title={selected.title} body="custom">
              <Stack gap={1.5} alignItems="flex-start" sx={{ p: 2 }}>
                <SeverityPill severity={selected.severity} />
                <Typography sx={{ overflowWrap: 'anywhere' }}>{selected.description}</Typography>
                {selected.recommendation && (
                  <Typography sx={{ overflowWrap: 'anywhere' }}>{selected.recommendation}</Typography>
                )}
                {selected.documentationUrl?.startsWith('https://') && (
                  <Button
                    component="a"
                    variant="plain"
                    href={selected.documentationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid={`${testId}-guidance-link`}
                  >
                    View guidance
                  </Button>
                )}
                {renderDetail?.(selected)}
              </Stack>
            </SectionCard>
          </Stack>
        )}
      </Drawer>
    </>
  );
}
