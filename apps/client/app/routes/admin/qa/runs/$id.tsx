/** Admin QA run detail (`/admin/qa/runs/$id`): suites, metrics, changes since the previous run, tests, report link. */
import { FC } from 'react';
import { Alert, Box, CircularProgress, Stack } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { qaRunRoute } from '@client/app/router';
import { useQaRunDetail } from '@client/app/hooks/data/qaStatus';
import StatusHeader from '@client/app/components/QaStatus/StatusHeader';
import BackToStatusLink from '@client/app/components/QaStatus/BackToStatusLink';
import RunDetail from '@client/app/components/QaStatus/RunDetail';

const QaRunPage: FC = () => {
  useDocumentTitle('QA Run');
  const { id } = qaRunRoute.useParams();
  const search = qaRunRoute.useSearch();
  const navigate = useNavigate();
  const { data, isLoading, isError } = useQaRunDetail(id);
  return (
    <Box>
      <Stack spacing={2}>
        <StatusHeader>
          <BackToStatusLink search={search} />
        </StatusHeader>
        {isLoading && <CircularProgress />}
        {isError && <Alert color="danger">Run not found.</Alert>}
        {data && (
          <RunDetail
            detail={data}
            onOpenTest={testKey => navigate({ to: '/admin/qa/tests/$testKey', params: { testKey }, search })}
            onOpenRun={runId => navigate({ to: '/admin/qa/runs/$id', params: { id: runId }, search })}
          />
        )}
      </Stack>
    </Box>
  );
};

export default QaRunPage;
