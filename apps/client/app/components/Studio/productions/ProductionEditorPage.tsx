import { useMemo, useState } from 'react';
import { Box, Button, CircularProgress, Typography } from '@mui/joy';
import { useIsMutating } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { isAxiosError } from 'axios';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { useGetSession } from '@client/app/hooks/data/sessions';
import {
  compositionErrorMessage,
  studioCompositionKeys,
  useStudioComposition,
} from '@client/app/hooks/data/studioCompositions';
import { StudioPanel } from '../design/StudioPanel';
import StudioV2Frame from '../v2/StudioV2Frame';
import DirectChatPanel from './DirectChatPanel';
import { ReadyToExportBanner } from './ExportPanel';
import ProductionEditor from './ProductionEditor';
import { ProductionActionsContext } from './productionActionsContext';
import { useDirectedProductionRun } from './useDirectedProductionRun';
import { useDirectRunProgress } from './useDirectRunProgress';
import { useProductionActions } from './useProductionActions';

/**
 * The production's stored Direct notebook, once its session loads (the session route answers only its owner) and
 * names this production as the one it directs.
 */
const useStoredDirectSession = (compositionId: string, storedSessionId: string | undefined, skip: boolean) => {
  const session = useGetSession(skip ? null : (storedSessionId ?? null));
  return session.data?.id === storedSessionId && session.data?.productionCompositionId === compositionId
    ? storedSessionId
    : undefined;
};

/**
 * /studio/productions/$compositionId: one production in the timeline editor, with a Direct chat beside it: the one
 * `directSessionId` (the `direct` search param) names, or else the production's stored one.
 */
const ProductionVisit = ({ compositionId, directSessionId }: ProductionEditorPageProps) => {
  const navigate = useNavigate();
  const composition = useStudioComposition(compositionId);
  // The editor starts its draft from this data once, so it waits for a copy fetched for this visit (the cached one
  // may predate an edit made elsewhere) and for any save still in flight from a previous visit. Latched, so later
  // saves and refetches, failed ones included, never unmount it.
  const savesInFlight = useIsMutating({ mutationKey: studioCompositionKeys.update(compositionId) });
  const [isReady, setIsReady] = useState(false);
  const { isLocked: isDirecting } = useDirectedProductionRun(compositionId);
  const actions = useProductionActions(compositionId, composition.data);
  // A one-click action writes to the production like Direct does, so it holds the same lock while it runs.
  const isLocked = isDirecting || actions.running !== null;
  const actionsValue = useMemo(
    () => ({ ...actions, ...(isDirecting && { blockedReason: 'Direct is editing this production' }) }),
    [actions, isDirecting]
  );
  const isFresh = composition.isFetchedAfterMount && !composition.isFetching && !composition.isError;
  if (!isReady && savesInFlight === 0 && composition.data && isFresh) setIsReady(true);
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

  const storedSessionId = useStoredDirectSession(
    compositionId,
    composition.data?.directSessionId,
    Boolean(directSessionId)
  );
  const chatSessionId = directSessionId ?? storedSessionId ?? null;
  // Hidden until a new Direct launch names its notebook, so closing never falls back to the stored chat.
  const [chatHidden, setChatHidden] = useState(false);
  const [launchedSessionId, setLaunchedSessionId] = useState(directSessionId);
  if (launchedSessionId !== directSessionId) {
    setLaunchedSessionId(directSessionId);
    if (directSessionId) setChatHidden(false);
  }
  const chatOpen = chatSessionId !== null && !chatHidden;
  const run = useDirectRunProgress(chatSessionId, composition.data?.shots.length ?? 0);
  const [exportSignal, setExportSignal] = useState(0);
  const showExport = () => setExportSignal(count => count + 1);
  const [dismissedRunId, setDismissedRunId] = useState<string | null>(null);
  const readyToExport =
    !run.isActive && run.progress.steps.assemble.state === 'done' && run.executionId !== dismissedRunId;

  const closeDirectChat = () => {
    setChatHidden(true);
    if (!directSessionId) return;
    void navigate({
      to: '/studio/productions/$compositionId',
      params: { compositionId },
      search: {},
      replace: true,
    });
  };

  return (
    <StudioV2Frame area="productions" testId="production-editor-page">
      {/* Once the editor shows, its header carries the way back. */}
      {!isReady && (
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
      )}
      {chatSessionId && !chatOpen && (
        <Button
          size="sm"
          variant="outlined"
          onClick={() => setChatHidden(false)}
          sx={{ alignSelf: 'flex-start' }}
          data-testid="production-direct-chat-reopen-btn"
        >
          Open Direct chat
        </Button>
      )}
      {!isReady && composition.isError ? (
        <StudioPanel testId="production-editor-error">
          <Typography level="body-sm">
            {isAxiosError(composition.error) && composition.error.response?.status === 404
              ? 'This production does not exist or is not yours.'
              : compositionErrorMessage(composition.error)}
          </Typography>
        </StudioPanel>
      ) : !isReady || !composition.data ? (
        <CircularProgress size="sm" data-testid="production-editor-loading" />
      ) : (
        <Box
          sx={{ display: 'flex', flexDirection: { xs: 'column', lg: 'row' }, alignItems: { lg: 'flex-start' }, gap: 2 }}
        >
          <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {readyToExport && (
              <ReadyToExportBanner
                timeline={composition.data.timeline}
                onExport={showExport}
                onDismiss={() => setDismissedRunId(run.executionId)}
              />
            )}
            <ProductionActionsContext.Provider value={actionsValue}>
              {/* Keyed so opening another production starts a fresh draft instead of carrying this one's state over. */}
              <ProductionEditor
                key={`${composition.data.id}:${editorMount}`}
                composition={composition.data}
                locked={isLocked}
                exportSignal={exportSignal}
              />
            </ProductionActionsContext.Provider>
          </Box>
          {chatOpen && (
            <DirectChatPanel
              key={chatSessionId}
              sessionId={chatSessionId}
              composition={composition.data}
              progress={run.progress}
              isRunning={run.isActive}
              onExport={showExport}
              onClose={closeDirectChat}
            />
          )}
        </Box>
      )}
    </StudioV2Frame>
  );
};

type ProductionEditorPageProps = { compositionId: string; directSessionId?: string };

// The route reuses this component across productions; the key makes each one a new visit.
const ProductionEditorPage = (props: ProductionEditorPageProps) => (
  <ProductionVisit key={props.compositionId} {...props} />
);

export default ProductionEditorPage;
