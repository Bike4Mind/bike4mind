import { useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  ChipDelete,
  CircularProgress,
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
import RemoveSpaceShareDialog from './RemoveSpaceShareDialog';
import SpaceListStatus from './SpaceListStatus';
import { mayTakeFocus } from './spaceShareFocus';

interface Props {
  sessionId: string;
  open: boolean;
  onNavigate?: () => void;
}

/**
 * Share a notebook read-only with one of the caller's Spaces, and list or remove the existing Space
 * shares. Renders nothing while EnableSpaces is off.
 */
export default function NotebookSpaceShares({ sessionId, open, onNavigate }: Props) {
  const { enabled } = useSpacesEnabled();
  const spacesQuery = useSpaces(enabled);
  const spaces = spacesQuery.data ?? [];
  const [shares, setShares] = useState<SessionSpaceShare[]>([]);
  const [organizationId, setOrganizationId] = useState<string | undefined>();
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const sectionRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef<HTMLButtonElement>(null);
  const startedByRef = useRef<Element | null>(null);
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

  // The control that had focus is disabled or gone after a share or removal.
  useEffect(() => {
    if (focusRequest && mayTakeFocus(startedByRef.current, sectionRef.current)) {
      (selectRef.current ?? sectionRef.current)?.focus();
    }
  }, [focusRequest]);

  const sharedIds = new Set(shares.map(s => s.spaceId));
  // Mirrors the space-shares route: an org notebook goes only to a Space inside that org.
  const blockedReason = (space: SpaceSummary): string | undefined =>
    sharedIds.has(space.id)
      ? 'Already shared with this Space'
      : organizationId && space.parentOrganizationId !== organizationId
        ? "Only a Space in this notebook's organization can be given it"
        : undefined;
  const knownName = (id: string) => spaces.find(s => s.id === id)?.name;
  const listFailed = !spacesQuery.data && spacesQuery.isError;
  // With no list, no share has a name, so rows are numbered to keep them apart.
  const shareName = (id: string) => {
    if (!listFailed) return knownName(id);
    return shares.length > 1 ? `Shared Space ${shares.findIndex(s => s.spaceId === id) + 1}` : 'Shared Space';
  };

  if (!enabled) return null;

  const add = () => {
    if (!spaceId) return;
    share.mutate(
      { spaceId, spaceName: knownName(spaceId) ?? 'that Space' },
      {
        onSuccess: next => {
          setShares(next);
          setSpaceId(null);
          setFocusRequest(n => n + 1);
        },
      }
    );
  };

  const remove = () => {
    if (!removingId) return;
    unshare.mutate(
      { spaceId: removingId, spaceName: shareName(removingId) ?? 'that Space' },
      {
        onSuccess: next => {
          setShares(next);
          setRemovingId(null);
          setFocusRequest(n => n + 1);
        },
      }
    );
  };

  return (
    <Box data-testid="notebook-space-shares" ref={sectionRef} tabIndex={-1}>
      <Divider>
        <Chip
          variant="soft"
          size="md"
          sx={theme => ({ backgroundColor: theme.palette.notebooklist.focusedBackground, flexShrink: 0 })}
        >
          Share with a Space
        </Chip>
      </Divider>
      <Stack spacing={1.5} sx={{ px: '2em', py: '1em' }}>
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
        <SpaceListStatus query={spacesQuery} testIdPrefix="notebook-space-shares" onNavigate={onNavigate} />
        {readState !== 'failed' && spaces.length > 0 && (
          <FormControl>
            <FormLabel sx={{ color: 'text.primary', fontSize: '14px', fontWeight: 600 }}>Space</FormLabel>
            <Box sx={{ display: 'flex', gap: 1 }}>
              <Select
                value={spaceId}
                disabled={readState !== 'ready' || share.isPending}
                placeholder="Choose one of your Spaces"
                onChange={(_e, value) => setSpaceId(value)}
                sx={{ flex: 1, minWidth: 0 }}
                renderValue={() => (
                  <Typography level="body-sm" noWrap>
                    {spaceId && knownName(spaceId)}
                  </Typography>
                )}
                slotProps={{
                  button: { 'data-testid': 'notebook-space-share-select', ref: selectRef, sx: { minWidth: 0 } },
                  // Joy's default popup layer sits under the modal.
                  // Joy's default min-width is max-content, which lets a long name widen the popup past the screen.
                  listbox: { sx: { zIndex: 1500, minWidth: 0, maxWidth: 'calc(100vw - 32px)' } },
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
                      <Stack sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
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
                color="success"
                disabled={!spaceId || pending}
                loading={share.isPending}
                onClick={event => {
                  startedByRef.current = event.currentTarget;
                  add();
                }}
              >
                Share
              </Button>
            </Box>
            <FormHelperText>Every member of the Space can read this notebook. They cannot edit it.</FormHelperText>
          </FormControl>
        )}
      </Stack>
      {readState !== 'failed' && (spacesQuery.data || spacesQuery.isError) && shares.length > 0 && (
        <Stack
          spacing={1}
          data-testid="notebook-space-share-list"
          sx={theme => ({
            alignItems: 'flex-start',
            p: '1em',
            m: '1em',
            mt: 0,
            border: `1px solid ${theme.palette.shareModal.sharedUsersBorder}`,
            borderRadius: '10px',
          })}
        >
          {shares.map(({ spaceId: id }) => (
            <Chip
              key={id}
              variant="soft"
              color="primary"
              size="md"
              data-testid={`notebook-space-share-row-${id}`}
              sx={theme => ({ backgroundColor: theme.palette.notebooklist.focusedBackground, maxWidth: '100%' })}
              endDecorator={
                <ChipDelete
                  data-testid={`notebook-space-share-remove-${id}`}
                  aria-label={`Remove share with ${shareName(id) ?? 'a Space you are not in'}`}
                  disabled={pending}
                  onDelete={() => setRemovingId(id)}
                >
                  {unshare.isPending && unshare.variables?.spaceId === id ? (
                    <CircularProgress size="sm" data-testid={`notebook-space-share-removing-${id}`} />
                  ) : undefined}
                </ChipDelete>
              }
            >
              {shareName(id) ?? 'A Space you are not in'}
            </Chip>
          ))}
        </Stack>
      )}
      <RemoveSpaceShareDialog
        open={removingId !== null}
        spaceName={removingId ? shareName(removingId) : undefined}
        itemNoun="notebook"
        pending={unshare.isPending}
        onConfirm={remove}
        onClose={() => setRemovingId(null)}
      />
    </Box>
  );
}
