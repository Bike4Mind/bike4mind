import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, FormControl, FormLabel, Option, Select, Sheet, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import type { ISpaceShare } from '@bike4mind/common';
import { useSpaces, type SpaceSummary } from '@client/app/hooks/data/spaces';
import { useSpacesEnabled } from '@client/app/hooks/useSpacesEnabled';
import { addAgentSpaceShare, removeAgentSpaceShare } from '@client/app/utils/agentsAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import RemoveSpaceShareDialog from '@client/app/components/common/RemoveSpaceShareDialog';
import SpaceListStatus from '@client/app/components/common/SpaceListStatus';

export interface AgentSpaceSharesSectionProps {
  agentId: string;
  isOwner: boolean;
  initialSpaces?: ISpaceShare[];
  /** An organization agent goes only to a Space inside that organization. */
  organizationId?: string;
  testIdPrefix?: string;
}

/** Owner-only: share the agent read-only with one of the owner's Spaces, and list or remove those shares. */
export function AgentSpaceSharesSection({
  agentId,
  isOwner,
  initialSpaces = [],
  organizationId,
  testIdPrefix = 'agent-space-shares',
}: AgentSpaceSharesSectionProps) {
  const { enabled } = useSpacesEnabled();
  const active = enabled && isOwner;
  const spacesQuery = useSpaces(active);
  const mySpaces = spacesQuery.data ?? [];
  const [shares, setShares] = useState<ISpaceShare[]>(initialSpaces);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  // The Space being added or removed, so the spinner lands on the control that was clicked.
  const [busy, setBusy] = useState<{ kind: 'add' | 'remove'; spaceId: string } | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const sectionRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef<HTMLButtonElement>(null);

  // The control that had focus is disabled or gone after a share or removal.
  useEffect(() => {
    if (focusRequest) (selectRef.current ?? sectionRef.current)?.focus();
  }, [focusRequest]);

  if (!active) return null;

  const sharedIds = new Set(shares.map(share => share.spaceId));
  // Mirrors the route: an org agent goes only to a Space whose parent is that org.
  const blockedReason = (space: SpaceSummary): string | undefined =>
    sharedIds.has(space.id)
      ? 'Already shared with this Space'
      : organizationId && space.parentOrganizationId !== organizationId
        ? "Only a Space in the agent's organization can be given this agent"
        : undefined;
  const knownName = (id: string) => mySpaces.find(space => space.id === id)?.name;

  const run = async (kind: 'add' | 'remove', id: string) => {
    const name = knownName(id) ?? 'that Space';
    setBusy({ kind, spaceId: id });
    try {
      const add = kind === 'add';
      setShares(await (add ? addAgentSpaceShare : removeAgentSpaceShare)(agentId, id));
      toast.success(add ? `Agent shared with ${name}` : `Agent is no longer shared with ${name}`);
      if (add) setSpaceId(null);
      else setRemovingId(null);
      setFocusRequest(n => n + 1);
    } catch (error) {
      const action = kind === 'add' ? 'share this agent with' : 'stop sharing this agent with';
      toast.error(`Could not ${action} ${name}: ${getErrorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet
      ref={sectionRef}
      tabIndex={-1}
      variant="outlined"
      sx={{ p: 2, borderRadius: 'md' }}
      data-testid={`${testIdPrefix}-section`}
    >
      <Typography level="title-md" sx={{ mb: 0.5 }}>
        Share with a Space
      </Typography>
      <Typography level="body-sm" sx={{ mb: 1.5 }}>
        Every member of the Space can see and use this agent. They cannot edit it, share it or spend its credits.
        Sharing takes effect right away and needs no Save.
      </Typography>

      <Box sx={{ mb: 1.5 }}>
        <SpaceListStatus query={spacesQuery} testIdPrefix={testIdPrefix} />
        {mySpaces.length > 0 && (
          <FormControl>
            <FormLabel>Space</FormLabel>
            <Stack direction="row" spacing={1}>
              <Select
                value={spaceId}
                placeholder="Choose one of your Spaces"
                onChange={(_e, value) => setSpaceId(value)}
                sx={{ flex: 1, minWidth: 0 }}
                renderValue={() => (
                  <Typography level="body-sm" noWrap>
                    {spaceId && knownName(spaceId)}
                  </Typography>
                )}
                slotProps={{
                  button: { 'data-testid': `${testIdPrefix}-select`, ref: selectRef, sx: { minWidth: 0 } },
                  // Joy's default min-width is max-content, which lets a long name widen the popup past the screen.
                  listbox: { sx: { minWidth: 0, maxWidth: 'calc(100vw - 32px)' } },
                }}
              >
                {mySpaces.map(space => {
                  const blocked = blockedReason(space);
                  return (
                    <Option
                      key={space.id}
                      value={space.id}
                      disabled={!!blocked}
                      data-testid={`${testIdPrefix}-option-${space.id}`}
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
                disabled={!spaceId || !!busy}
                loading={busy?.kind === 'add'}
                onClick={() => spaceId && run('add', spaceId)}
                data-testid={`${testIdPrefix}-add-btn`}
              >
                Share
              </Button>
            </Stack>
          </FormControl>
        )}
      </Box>

      {spacesQuery.data && shares.length > 0 && (
        <Stack spacing={1} data-testid={`${testIdPrefix}-list`}>
          {shares.map(share => (
            <Box
              key={share.spaceId}
              sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
              data-testid={`${testIdPrefix}-row-${share.spaceId}`}
            >
              <Typography level="body-sm" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {knownName(share.spaceId) ?? 'A Space you are not in'}
              </Typography>
              <Button
                size="sm"
                variant="plain"
                color="danger"
                aria-label={`Remove share with ${knownName(share.spaceId) ?? 'a Space you are not in'}`}
                disabled={!!busy}
                loading={busy?.kind === 'remove' && busy.spaceId === share.spaceId}
                onClick={() => setRemovingId(share.spaceId)}
                data-testid={`${testIdPrefix}-remove-${share.spaceId}`}
              >
                Remove
              </Button>
            </Box>
          ))}
        </Stack>
      )}
      <RemoveSpaceShareDialog
        open={removingId !== null}
        spaceName={removingId ? knownName(removingId) : undefined}
        itemNoun="agent"
        pending={busy?.kind === 'remove'}
        onConfirm={() => removingId && run('remove', removingId)}
        onClose={() => setRemovingId(null)}
      />
    </Sheet>
  );
}

export default AgentSpaceSharesSection;
