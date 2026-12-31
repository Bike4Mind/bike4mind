import React, { useState } from 'react';
import {
  Box,
  Button,
  FormControl,
  FormHelperText,
  FormLabel,
  Option,
  Select,
  Sheet,
  Stack,
  Typography,
} from '@mui/joy';
import { toast } from 'sonner';
import type { ISpaceShare } from '@bike4mind/common';
import { useSpaces, type SpaceSummary } from '@client/app/hooks/data/spaces';
import { useSpacesEnabled } from '@client/app/hooks/useSpacesEnabled';
import { addAgentSpaceShare, removeAgentSpaceShare } from '@client/app/utils/agentsAPICalls';
import { getErrorMessage } from '@client/app/utils/error';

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
  const { data: mySpaces = [] } = useSpaces(active);
  const [shares, setShares] = useState<ISpaceShare[]>(initialSpaces);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!active) return null;

  // Mirrors the route: an org agent goes only to a Space whose parent is that org.
  const blockedReason = (space: SpaceSummary): string | undefined =>
    organizationId && space.parentOrganizationId !== organizationId
      ? "Only a Space in the agent's organization can be given this agent"
      : undefined;
  const nameOf = (id: string) => mySpaces.find(space => space.id === id)?.name ?? 'A Space';
  const available = mySpaces.filter(space => !shares.some(share => share.spaceId === space.id));

  const run = async (action: () => Promise<ISpaceShare[]>) => {
    setBusy(true);
    try {
      setShares(await action());
      setSpaceId(null);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet variant="outlined" sx={{ p: 2, borderRadius: 'md' }} data-testid={`${testIdPrefix}-section`}>
      <Typography level="title-md" sx={{ mb: 0.5 }}>
        Share with a Space
      </Typography>
      <Typography level="body-sm" sx={{ mb: 1.5 }}>
        Every member of the Space can see and use this agent. They cannot edit it, share it or spend its credits.
      </Typography>

      <FormControl sx={{ mb: 1.5 }}>
        <FormLabel>Space</FormLabel>
        <Stack direction="row" spacing={1}>
          <Select
            value={spaceId}
            placeholder="Choose one of your Spaces"
            onChange={(_e, value) => setSpaceId(value)}
            sx={{ flex: 1 }}
            slotProps={{ button: { 'data-testid': `${testIdPrefix}-select` } }}
          >
            {available.map(space => {
              const blocked = blockedReason(space);
              return (
                <Option
                  key={space.id}
                  value={space.id}
                  disabled={!!blocked}
                  data-testid={`${testIdPrefix}-option-${space.id}`}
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
            disabled={!spaceId || busy}
            loading={busy}
            onClick={() => spaceId && run(() => addAgentSpaceShare(agentId, spaceId))}
            data-testid={`${testIdPrefix}-add-btn`}
          >
            Share
          </Button>
        </Stack>
        {mySpaces.length === 0 && <FormHelperText>You are not in any Space yet.</FormHelperText>}
      </FormControl>

      {shares.length > 0 && (
        <Stack spacing={1} data-testid={`${testIdPrefix}-list`}>
          {shares.map(share => (
            <Box
              key={share.spaceId}
              sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
              data-testid={`${testIdPrefix}-row-${share.spaceId}`}
            >
              <Typography level="body-sm">{nameOf(share.spaceId)}</Typography>
              <Button
                size="sm"
                variant="plain"
                color="danger"
                disabled={busy}
                onClick={() => run(() => removeAgentSpaceShare(agentId, share.spaceId))}
                data-testid={`${testIdPrefix}-remove-${share.spaceId}`}
              >
                Remove
              </Button>
            </Box>
          ))}
        </Stack>
      )}
    </Sheet>
  );
}

export default AgentSpaceSharesSection;
