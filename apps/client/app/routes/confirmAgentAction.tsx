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
  const selfPath = `/confirm/agent-action/${id}`;

  useEffect(() => {
    if (!currentUser) navigate({ to: '/login', search: { redirectTo: selfPath } });
  }, [currentUser, navigate, selfPath]);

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
          Page
        </Typography>
        <Typography level="title-md" data-testid="confirm-agent-action-title">
          {action.summary.title || action.public_id || 'Untitled page'}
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
      <Box>
        <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
          Who can see it
        </Typography>
        <Stack direction="row" spacing={1} alignItems="center" data-testid="confirm-agent-action-audience">
          {action.summary.from && (
            <>
              <Chip size="sm" variant="soft">
                {audienceLabel(action.summary.from)}
              </Chip>
              <Typography level="body-sm" aria-label="becomes">
                {'->'}
              </Typography>
            </>
          )}
          <Chip size="sm" variant="soft" color="warning">
            {audienceLabel(action.summary.to)}
          </Chip>
        </Stack>
      </Box>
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
        One of your API keys asked to do this. It needs your approval because it would show the page to more people than
        the key may reach on its own.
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
