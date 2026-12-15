/** Admin QA test history (`/admin/qa/tests/$testKey`): last 50 results and the flake rate. */
import { FC } from 'react';
import { Alert, Box, CircularProgress, Stack } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { qaTestRoute } from '@client/app/router';
import { useQaTestHistory } from '@client/app/hooks/data/qaStatus';
import StatusHeader from '@client/app/components/QaStatus/StatusHeader';
import BackToStatusLink from '@client/app/components/QaStatus/BackToStatusLink';
import TestHistory from '@client/app/components/QaStatus/TestHistory';

const QaTestPage: FC = () => {
  useDocumentTitle('QA Test');
  // The router decodes the segment; the hook re-sends the key as ?testKey=, never as a path.
  const { testKey } = qaTestRoute.useParams();
  const search = qaTestRoute.useSearch();
  const navigate = useNavigate();
  const { data, isLoading, isError } = useQaTestHistory(testKey);
  return (
    <Box>
      <Stack spacing={2}>
        <StatusHeader>
          <BackToStatusLink search={search} />
        </StatusHeader>
        {isLoading && <CircularProgress />}
        {isError && <Alert color="danger">No results for this test.</Alert>}
        {data && (
          <TestHistory
            history={data}
            onOpenRun={id => navigate({ to: '/admin/qa/runs/$id', params: { id }, search })}
          />
        )}
      </Stack>
    </Box>
  );
};

export default QaTestPage;
