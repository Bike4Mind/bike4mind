import { useState } from 'react';
import { Box, Button, CircularProgress, Typography } from '@mui/joy';
import { useIsMutating } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { isAxiosError } from 'axios';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import {
  compositionErrorMessage,
  studioCompositionKeys,
  useStudioComposition,
} from '@client/app/hooks/data/studioCompositions';
import { StudioPanel } from '../design/StudioPanel';
import StudioV2Frame from '../v2/StudioV2Frame';
import DirectChatPanel from './DirectChatPanel';
import ProductionEditor from './ProductionEditor';
import { useDirectedProductionRun } from './useDirectedProductionRun';

/**
 * /studio/productions/$compositionId: one production in the timeline editor, with the Direct run's chat beside it
 * when `directSessionId` (the `direct` search param) names one.
 */
const ProductionEditorPage = ({
  compositionId,
  directSessionId,
}: {
  compositionId: string;
  directSessionId?: string;
}) => {
  const navigate = useNavigate();
  const composition = useStudioComposition(compositionId);
  // A save from a previous visit may still be in flight; the editor starts its draft from this data once, so it
  // waits for that save to land in the cache. Latched, so the editor's own saves never unmount it.
  const savesInFlight = useIsMutating({ mutationKey: studioCompositionKeys.update(compositionId) });
  const [isReady, setIsReady] = useState(false);
  const { isLocked } = useDirectedProductionRun(compositionId);
  if (!isReady && savesInFlight === 0 && composition.data) setIsReady(true);
  // The editor's drafts read their data once, so it remounts on each server version that lands while locked (the
  // agent's writes). Only once it has rendered locked: an editor unmounting before then would send its draft on the
  // way out. Unlocked, it follows its own saves without remounting.
  const serverVersion = composition.data ? new Date(composition.data.updatedAt).getTime() : null;
  const [editorMount, setEditorMount] = useState(0);
  const [mounted, setMounted] = useState({ locked: isLocked, version: serverVersion });
  if (mounted.locked && mounted.version !== serverVersion) {
    setMounted({ locked: isLocked, version: serverVersion });
    setEditorMount(count => count + 1);
  } else if (mounted.locked !== isLocked || (!isLocked && mounted.version !== serverVersion)) {
    setMounted({ locked: isLocked, version: isLocked ? mounted.version : serverVersion });
  }
  useDocumentTitle(composition.data ? `${composition.data.title} - Productions Studio` : 'Productions Studio');
  const closeDirectChat = () =>
    void navigate({
      to: '/studio/productions/$compositionId',
      params: { compositionId },
      search: {},
      replace: true,
    });

  return (
    <StudioV2Frame area="productions" testId="production-editor-page">
      <Button
        component={Link}
        to="/studio/productions"
        size="sm"
        variant="plain"
        sx={{ alignSelf: 'flex-start' }}
        data-testid="production-back-link"
      >
        All productions
      </Button>
      {composition.isPending || (composition.data && !isReady) ? (
        <CircularProgress size="sm" data-testid="production-editor-loading" />
      ) : composition.isError ? (
        <StudioPanel testId="production-editor-error">
          <Typography level="body-sm">
            {isAxiosError(composition.error) && composition.error.response?.status === 404
              ? 'This production does not exist or is not yours.'
              : compositionErrorMessage(composition.error)}
          </Typography>
        </StudioPanel>
      ) : (
        <Box
          sx={{ display: 'flex', flexDirection: { xs: 'column', lg: 'row' }, alignItems: { lg: 'flex-start' }, gap: 2 }}
        >
          <Box sx={{ flex: 1, minWidth: 0 }}>
            {/* Keyed so opening another production starts a fresh draft instead of carrying this one's state over. */}
            <ProductionEditor
              key={`${composition.data.id}:${editorMount}`}
              composition={composition.data}
              locked={isLocked}
            />
          </Box>
          {directSessionId && (
            <DirectChatPanel key={directSessionId} sessionId={directSessionId} onClose={closeDirectChat} />
          )}
        </Box>
      )}
    </StudioV2Frame>
  );
};

export default ProductionEditorPage;
