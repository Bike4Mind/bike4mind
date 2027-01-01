import { useEffect, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  ChipDelete,
  Divider,
  FormControl,
  FormHelperText,
  FormLabel,
  Option,
  Select,
  Stack,
  Typography,
} from '@mui/joy';
import { getSessionByIdFromServer } from '@client/app/utils/sessionsAPICalls';
import {
  useShareSessionWithSpace,
  useSpaces,
  useUnshareSessionFromSpace,
  type SessionSpaceShare,
  type SpaceSummary,
} from '@client/app/hooks/data/spaces';
import { useSpacesEnabled } from '@client/app/hooks/useSpacesEnabled';

interface Props {
  sessionId: string;
  open: boolean;
}

/**
 * Share a notebook read-only with one of the caller's Spaces, and list or remove the existing Space
 * shares. Renders nothing while EnableSpaces is off or when there is nothing to show.
 */
export default function NotebookSpaceShares({ sessionId, open }: Props) {
  const { enabled } = useSpacesEnabled();
  const { data: spaces = [] } = useSpaces(enabled);
  const [shares, setShares] = useState<SessionSpaceShare[]>([]);
  const [organizationId, setOrganizationId] = useState<string | undefined>();
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const [settled, setSettled] = useState<{ key: string; status: 'ready' | 'failed' }>();
  const readKey = `${sessionId}:${reads}`;
  const readState = settled?.key === readKey ? settled.status : 'loading';
  const share = useShareSessionWithSpace(sessionId);
  const unshare = useUnshareSessionFromSpace(sessionId);
  // The controls wait for the read so its late result cannot overwrite a share the user just changed.
  const pending = share.isPending || unshare.isPending || readState !== 'ready';

  useEffect(() => {
    if (!open || !enabled) return;
    let active = true;
    getSessionByIdFromServer(sessionId)
      .then(session => {
        if (!active) return;
        setShares(session.spaces ?? []);
        setOrganizationId(session.organizationId ?? undefined);
        setSettled({ key: readKey, status: 'ready' });
      })
      .catch(() => {
        if (active) setSettled({ key: readKey, status: 'failed' });
      });
    return () => {
      active = false;
    };
  }, [open, enabled, sessionId, readKey]);

  const sharedIds = new Set(shares.map(s => s.spaceId));
  // Mirrors the space-shares route: an org notebook goes only to a Space inside that org.
  const blockedReason = (space: SpaceSummary): string | undefined =>
    sharedIds.has(space.id)
      ? 'Already shared with this Space'
      : organizationId && space.parentOrganizationId !== organizationId
        ? "Only a Space in this notebook's organization can be given it"
        : undefined;
  const nameOf = (id: string) => spaces.find(s => s.id === id)?.name ?? 'A Space you are not in';

  if (!enabled || (spaces.length === 0 && shares.length === 0 && readState !== 'failed')) return null;

  const add = () => {
    if (!spaceId) return;
    share.mutate(spaceId, {
      onSuccess: next => {
        setShares(next);
        setSpaceId(null);
      },
    });
  };

  return (
    <Box data-testid="notebook-space-shares">
      <Divider>
        <Chip variant="soft" size="md" sx={{ flexShrink: 0 }}>
          A Space
        </Chip>
      </Divider>
      <Stack spacing={1.5} sx={{ p: 2 }}>
        {readState === 'failed' && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Typography level="body-sm" color="danger" data-testid="notebook-space-shares-error">
              Could not load the Spaces this notebook is shared with.
            </Typography>
            <Button
              size="sm"
              variant="outlined"
              data-testid="notebook-space-shares-retry"
              onClick={() => setReads(n => n + 1)}
            >
              Retry
            </Button>
          </Box>
        )}
        {readState !== 'failed' && spaces.length > 0 && (
          <FormControl>
            <FormLabel>Share with a Space</FormLabel>
            <Box sx={{ display: 'flex', gap: 1 }}>
              <Select
                value={spaceId}
                disabled={readState !== 'ready'}
                placeholder="Choose one of your Spaces"
                onChange={(_e, value) => setSpaceId(value)}
                sx={{ flex: 1, minWidth: 0 }}
                slotProps={{
                  button: { 'data-testid': 'notebook-space-share-select' },
                  // Joy's default popup layer sits under the modal.
                  listbox: { sx: { zIndex: 1500 } },
                }}
              >
                {spaces.map(space => {
                  const blocked = blockedReason(space);
                  return (
                    <Option
                      key={space.id}
                      value={space.id}
                      disabled={!!blocked}
                      data-testid={`notebook-space-share-option-${space.id}`}
                    >
                      <Stack>
                        <Typography level="body-sm">{space.name}</Typography>
                        {blocked && (
                          <Typography level="body-xs" textColor="text.tertiary">
                            {blocked}
                          </Typography>
                        )}
                      </Stack>
                    </Option>
                  );
                })}
              </Select>
              <Button
                data-testid="notebook-space-share-add-btn"
                disabled={!spaceId || pending}
                loading={share.isPending}
                onClick={add}
              >
                Share
              </Button>
            </Box>
            <FormHelperText>Every member of the Space can read this notebook. They cannot edit it.</FormHelperText>
          </FormControl>
        )}
        {readState !== 'failed' &&
          shares.map(({ spaceId: id }) => (
            <Chip
              key={id}
              variant="soft"
              color="primary"
              size="md"
              data-testid={`notebook-space-share-row-${id}`}
              endDecorator={
                <ChipDelete
                  data-testid={`notebook-space-share-remove-${id}`}
                  disabled={pending}
                  onClick={() => unshare.mutate(id, { onSuccess: setShares })}
                />
              }
            >
              {nameOf(id)}
            </Chip>
          ))}
      </Stack>
    </Box>
  );
}
