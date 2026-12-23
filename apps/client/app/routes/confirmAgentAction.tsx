import { useEffect } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import { Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Stack, Typography } from '@mui/joy';
import Warning from '@mui/icons-material/Warning';
import type { McpConfirmationResource } from '@bike4mind/common';
import { useUser } from '../contexts/UserContext';
import { useDecideMcpConfirmation, useMcpConfirmation } from '../hooks/data/mcpConfirmations';
import { PUBLISH_ACCESS_META, type PublishAccess } from '../components/common/PublishAccessBadge';

/**
 * /confirm/agent-action/$id: the `confirm_url` an API key gets back when a publish action is held above its
 * exposure ceiling (apps/client/server/services/publish/exposureCeiling.ts). The signed-in owner approves or
 * denies it here; the action then runs as the key (executeMcpConfirmation.ts).
 */

const OPERATION_LABELS: Record<string, string> = {
  finalize: 'Publish a new version of the page',
  publishStored: 'Publish the page',
  republishStored: 'Publish a new version of the page',
  updateSettings: 'Change the page settings',
  createShareLink: 'Create a share link',
  restore: 'Restore an earlier version of the page',
  unpublish: 'Unpublish the page',
  unpublishStored: 'Unpublish the page',
  createComment: 'Comment on the page',
  updateComment: 'Edit a comment on the page',
  deleteSession: 'Delete the notebook, with the files you uploaded to it',
  startAgentExecution: 'Start an agent run that may use these tools',
  deleteFunction: 'Delete the function, with its pinned code, data files and shares',
  addDataLakeFile: 'Add a file to the data lake',
};

const REMOVALS = new Set(['unpublish', 'unpublishStored']);
// Deletes that take something away from its owner rather than open or close a page to an audience.
const DELETES = new Set(['deleteSession', 'deleteFunction']);
// Not a page at all: an agent run whose outbound tools the owner approves (agentRunConfirmation.ts).
const AGENT_RUNS = new Set(['startAgentExecution']);
// A file added to a lake others can read (lakeFileConfirmation.ts); `summary.to` is its audience.
const LAKE_ADDS = new Set(['addDataLakeFile']);

const SUBJECTS: Record<string, string> = {
  deleteSession: 'Notebook',
  deleteFunction: 'Function',
  addDataLakeFile: 'Data lake',
  startAgentExecution: 'Outbound tools',
};

const LAKE_AUDIENCES: Record<string, string> = {
  public: 'Everyone (public lake)',
  organization: 'Your organization',
  shared: 'People the lake is shared with',
};

const audienceLabel = (visibility?: string) =>
  (visibility && PUBLISH_ACCESS_META[visibility as PublishAccess]?.label) || visibility || 'Unknown';

const SETTLED: Record<Exclude<McpConfirmationResource['status'], 'pending'>, { title: string; body: string }> = {
  executing: { title: 'Running', body: 'This action was approved and is running now. Reload to see how it ended.' },
  approved: { title: 'Approved', body: 'You approved this action and it ran.' },
  failed: { title: 'Approved, but it did not run', body: '' },
  declined: { title: 'Declined', body: 'You declined this action. Nothing was changed.' },
  expired: {
    title: 'Expired',
    body: 'Nobody answered this action within the hour, so it lapsed. Nothing was changed.',
  },
  withdrawn: {
    title: 'Withdrawn',
    body: 'The agent withdrew this action before it was answered. Nothing was changed.',
  },
};

function Frame({ testId, children }: { testId: string; children: React.ReactNode }) {
  return (
    <Box sx={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', p: 2 }}>
      <Card variant="outlined" sx={{ maxWidth: 540, width: '100%', boxShadow: 'lg' }} data-testid={testId}>
        <CardContent sx={{ p: { xs: 2, sm: 4 }, gap: 2 }}>{children}</CardContent>
      </Card>
    </Box>
  );
}

export default function ConfirmAgentActionPage() {
  const navigate = useNavigate();
  const { id } = useParams({ strict: false }) as { id: string };
  const { currentUser } = useUser();
  const query = useMcpConfirmation(id, !!currentUser);
  const decide = useDecideMcpConfirmation(id);
  const selfPath = `/confirm/agent-action/${encodeURIComponent(id)}`;

  useEffect(() => {
    if (!currentUser) navigate({ to: '/login', search: { redirectTo: selfPath }, replace: true });
  }, [currentUser, navigate, selfPath]);

  const policyRequired = !!query.error?.response?.data?.policyAcceptanceRequired;
  const goToAcceptPolicies = () => navigate({ to: '/accept-policies', search: { redirectTo: selfPath } });
  useEffect(() => {
    // Replaces this entry, so Back from /accept-policies does not land here and bounce forward again.
    if (policyRequired) navigate({ to: '/accept-policies', search: { redirectTo: selfPath }, replace: true });
  }, [policyRequired, navigate, selfPath]);

  if (!currentUser) return null;

  if (query.isPending) {
    return (
      <Frame testId="confirm-agent-action-loading">
        <Stack alignItems="center" sx={{ py: 4 }}>
          <CircularProgress />
        </Stack>
      </Frame>
    );
  }

  if (policyRequired) {
    return (
      <Frame testId="confirm-agent-action-policy-required">
        <Typography level="body-md">
          Your account needs to accept the Terms of Service and Acceptable Use Policy before you can answer this.
        </Typography>
        <Button onClick={goToAcceptPolicies} data-testid="confirm-agent-action-accept-policies-btn">
          Review policies
        </Button>
      </Frame>
    );
  }

  if (query.isError && query.error.response?.status !== 404) {
    return (
      <Frame testId="confirm-agent-action-load-error">
        <Typography level="h3">Could not load this action</Typography>
        <Typography level="body-md">Something went wrong reading it. Nothing was changed.</Typography>
        <Button
          variant="outlined"
          loading={query.isFetching}
          onClick={() => void query.refetch()}
          data-testid="confirm-agent-action-retry-btn"
        >
          Try again
        </Button>
      </Frame>
    );
  }

  if (query.isError || !query.data) {
    return (
      <Frame testId="confirm-agent-action-not-found">
        <Typography level="h3">Action not found</Typography>
        <Typography level="body-md">
          This link does not name an action waiting for you. It may belong to another account.
        </Typography>
      </Frame>
    );
  }

  const action = query.data;
  const isDelete = DELETES.has(action.operation);
  const isAgentRun = AGENT_RUNS.has(action.operation);
  const isLakeAdd = LAKE_ADDS.has(action.operation);
  const removal = REMOVALS.has(action.operation);
  const { from_organization: fromOrganization, to_organization: toOrganization } = action.summary;
  const movesOrganization = !removal && !!fromOrganization && fromOrganization !== toOrganization;
  const widens =
    !removal && ((!!action.summary.from && action.summary.from !== action.summary.to) || movesOrganization);
  const answer = (choice: 'approve' | 'deny') =>
    decide.mutate(choice, {
      onError: error => {
        if (error.response?.data?.policyAcceptanceRequired) {
          navigate({ to: '/accept-policies', search: { redirectTo: selfPath } });
        }
      },
    });

  const details = (
    <Stack spacing={1.5}>
      <Box>
        <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
          {SUBJECTS[action.operation] ?? 'Page'}
        </Typography>
        <Typography level="title-md" data-testid="confirm-agent-action-title">
          {action.summary.title ||
            action.public_id ||
            `Untitled ${(SUBJECTS[action.operation] ?? 'Page').toLowerCase()}`}
        </Typography>
      </Box>
      <Box>
        <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
          The agent wants to
        </Typography>
        <Typography level="body-md" data-testid="confirm-agent-action-operation">
          {OPERATION_LABELS[action.operation] ?? action.operation}
        </Typography>
      </Box>
      {isLakeAdd && (
        <Box>
          <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
            File
          </Typography>
          <Typography level="title-sm" data-testid="confirm-agent-action-subject">
            {action.summary.subject || 'Unnamed file'}
          </Typography>
        </Box>
      )}
      {isLakeAdd && (
        <Box>
          <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
            Who can read it
          </Typography>
          <Stack direction="row" spacing={1} alignItems="center" data-testid="confirm-agent-action-audience">
            <Chip size="sm" variant="soft" color="warning">
              {LAKE_AUDIENCES[action.summary.to] ?? action.summary.to}
            </Chip>
          </Stack>
        </Box>
      )}
      {!isDelete && !isAgentRun && !isLakeAdd && (
        <Box>
          <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
            {removal ? 'Who can see it now' : 'Who can see it'}
          </Typography>
          <Stack direction="row" spacing={1} alignItems="center" data-testid="confirm-agent-action-audience">
            {widens && (
              <>
                <Chip size="sm" variant="soft">
                  {audienceLabel(action.summary.from)}
                  {action.summary.from === 'organization' && fromOrganization ? `: ${fromOrganization}` : ''}
                </Chip>
                <Typography level="body-sm" aria-label="becomes">
                  {'->'}
                </Typography>
              </>
            )}
            <Chip size="sm" variant="soft" color={widens ? 'warning' : 'neutral'}>
              {audienceLabel(removal ? (action.summary.from ?? action.summary.to) : action.summary.to)}
              {!removal && action.summary.to === 'organization' && toOrganization ? `: ${toOrganization}` : ''}
            </Chip>
          </Stack>
        </Box>
      )}
    </Stack>
  );

  if (action.status !== 'pending') {
    const settled = SETTLED[action.status];
    return (
      <Frame testId={`confirm-agent-action-${action.status}`}>
        <Typography level="h3">{settled.title}</Typography>
        <Typography level="body-md">
          {action.status === 'failed' ? action.error || 'It failed.' : settled.body}
        </Typography>
        {details}
      </Frame>
    );
  }

  return (
    <Frame testId="confirm-agent-action-pending">
      <Typography level="h3">Confirm an agent action</Typography>
      <Typography level="body-sm" sx={{ color: 'text.secondary' }}>
        {isAgentRun
          ? 'One of your API keys asked to start an agent run with these tools. They reach the open web or publish for you, so an API key always needs your approval to use them.'
          : isDelete
            ? `One of your API keys asked to do this. Deleting a ${(SUBJECTS[action.operation] ?? 'notebook').toLowerCase()} always needs your approval, and it cannot be undone.`
            : isLakeAdd
              ? 'One of your API keys asked to add a file to a data lake other people can read. That always needs your approval.'
              : removal
                ? 'One of your API keys asked to do this. Taking a page down always needs your approval.'
                : 'One of your API keys asked to do this. It needs your approval because it would show the page to more people than the key may reach on its own.'}
      </Typography>
      {details}
      <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
        Expires {new Date(action.expires_at).toLocaleString()}
      </Typography>
      <Alert color="warning" variant="soft" startDecorator={<Warning />}>
        Only approve if you asked an agent to do this.
      </Alert>
      {decide.isError && !decide.error.response?.data?.policyAcceptanceRequired && (
        <Alert color="danger" variant="soft" data-testid="confirm-agent-action-error">
          {decide.error.response?.data?.error || 'Could not answer this action. Try again.'}
        </Alert>
      )}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
        <Button
          color="success"
          size="lg"
          fullWidth
          loading={decide.isPending && decide.variables === 'approve'}
          disabled={decide.isPending}
          onClick={() => answer('approve')}
          data-testid="confirm-agent-action-approve-btn"
        >
          Approve
        </Button>
        <Button
          variant="outlined"
          color="neutral"
          size="lg"
          fullWidth
          loading={decide.isPending && decide.variables === 'deny'}
          disabled={decide.isPending}
          onClick={() => answer('deny')}
          data-testid="confirm-agent-action-deny-btn"
        >
          Deny
        </Button>
      </Stack>
    </Frame>
  );
}
