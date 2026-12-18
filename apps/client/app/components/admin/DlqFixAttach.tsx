import { Button, Input, Stack, Typography } from '@mui/joy';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';
import { AdminPermissionAction } from './shared/MissingPermission';

type FixVerification = 'unavailable' | 'unverified' | 'verified';

const RESULT_TEXT: Record<FixVerification, string> = {
  verified: 'Fix PR attached and verified: it is merged into the commit the consumer runs.',
  unverified:
    'Fix PR attached. Not verified yet: it is not merged into the commit the consumer runs, or that could not be checked.',
  unavailable: 'Fix PR attached.',
};

/** Attaches a fix PR to every recorded dead letter that shares this message's failure signature. */
export function DlqFixAttach({ queueLabel, messageId }: { queueLabel: string; messageId: string }) {
  const [open, setOpen] = useState(false);
  const [prUrl, setPrUrl] = useState('');
  const client = useQueryClient();
  const attach = useMutation({
    mutationFn: async () =>
      (
        await api.post<{ fixVerification: FixVerification }>('/api/admin/dlq/fix', {
          queue: queueLabel,
          message: messageId,
          prUrl,
        })
      ).data,
    onSuccess: data => {
      toast.success(RESULT_TEXT[data.fixVerification]);
      setOpen(false);
      setPrUrl('');
      return client.invalidateQueries({ queryKey: ['admin', 'dlq'] });
    },
    onError: error => toast.error(error.message),
  });
  return (
    <AdminPermissionAction requirement="settings:manage">
      {disabled =>
        open ? (
          <Stack gap={0.5} onClick={event => event.stopPropagation()}>
            <Input
              size="sm"
              placeholder="https://github.com/owner/repo/pull/123"
              value={prUrl}
              onChange={event => setPrUrl(event.target.value)}
              slotProps={{ input: { 'aria-label': 'Fix pull request URL', 'data-testid': `dlq-fix-url-${messageId}` } }}
            />
            <Typography level="body-xs">
              Applies to every recorded failure with the same signature. Verified only once merged into the commit the
              consumer runs. Nothing is replayed.
            </Typography>
            <Stack direction="row" gap={1}>
              <Button
                size="sm"
                data-testid={`dlq-fix-save-btn-${messageId}`}
                disabled={disabled || !prUrl.trim()}
                loading={attach.isPending}
                onClick={() => attach.mutate()}
              >
                Attach
              </Button>
              <Button size="sm" variant="plain" onClick={() => setOpen(false)}>
                Cancel
              </Button>
            </Stack>
          </Stack>
        ) : (
          <Button
            size="sm"
            variant="outlined"
            data-testid={`dlq-fix-open-btn-${messageId}`}
            disabled={disabled}
            onClick={event => {
              event.stopPropagation();
              setOpen(true);
            }}
          >
            Attach fix PR
          </Button>
        )
      }
    </AdminPermissionAction>
  );
}
