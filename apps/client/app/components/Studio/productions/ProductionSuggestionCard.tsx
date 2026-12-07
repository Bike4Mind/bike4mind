import { useState } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, IconButton, Stack, Typography } from '@mui/joy';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import MovieCreationOutlinedIcon from '@mui/icons-material/MovieCreationOutlined';
import { toast } from 'sonner';
import { studioDirectorBriefing } from '@bike4mind/common';
import { useStudioFeature } from '@client/app/components/Studio/useStudioFeature';
import { useCreateStudioComposition } from '@client/app/hooks/data/studioCompositions';
import { useDirectUnavailableReason } from './DirectButton';
import { detectProductionRequest, type ProductionRequest } from './productionRequest';
import { useDirectLaunch } from './useDirectLaunch';

const MAX_DISMISSED = 50;

type DismissedState = { dismissedIds: string[]; dismiss: (id: string) => void };

export const useDismissedProductionSuggestions = create<DismissedState>()(
  persist(
    set => ({
      dismissedIds: [],
      dismiss: id =>
        set(state =>
          state.dismissedIds.includes(id) ? state : { dismissedIds: [...state.dismissedIds, id].slice(-MAX_DISMISSED) }
        ),
    }),
    { name: 'production-suggestion-dismissed' }
  )
);

type ProductionSuggestionCardProps = {
  prompt: string | undefined;
  /** The turn the suggestion belongs to; a dismissal is remembered per turn. */
  questId: string | undefined;
};

type SuggestionProps = { request: ProductionRequest; questId: string | undefined };

const Suggestion = ({ request, questId }: SuggestionProps) => {
  const productionsOpen = useStudioFeature('productions');
  const directUnavailable = useDirectUnavailableReason() !== undefined;
  const dismissed = useDismissedProductionSuggestions(state =>
    questId ? state.dismissedIds.includes(questId) : false
  );
  const dismiss = useDismissedProductionSuggestions(state => state.dismiss);
  const createComposition = useCreateStudioComposition();
  const launchDirect = useDirectLaunch();
  const navigate = useNavigate();
  const [starting, setStarting] = useState(false);

  if (!productionsOpen || directUnavailable || dismissed) return null;

  const isFilm = request.template === 'short_film';

  const start = async () => {
    if (starting) return;
    setStarting(true);
    let composition: Awaited<ReturnType<typeof createComposition.mutateAsync>>;
    try {
      composition = await createComposition.mutateAsync({
        title: request.title,
        template: request.template,
        brief: { summary: request.brief },
      });
    } catch {
      // The mutation's own onError already toasts the failure.
      setStarting(false);
      return;
    }
    const compositionId = composition.id;
    try {
      await launchDirect({ compositionId, brief: request.brief, briefing: studioDirectorBriefing(composition) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not start directing. Please try again.');
      setStarting(false);
      return;
    }
    if (questId) dismiss(questId);
    toast.success('Production created. Directing has started.', {
      action: {
        label: 'Open production',
        onClick: () => void navigate({ to: '/studio/productions/$compositionId', params: { compositionId } }),
      },
    });
  };

  return (
    <Alert
      data-testid="production-suggestion-card"
      variant="soft"
      color="primary"
      startDecorator={<MovieCreationOutlinedIcon />}
      sx={{ mt: 1, alignItems: 'center' }}
      endDecorator={
        <Stack direction="row" spacing={1} alignItems="center">
          <Button
            size="sm"
            loading={starting}
            onClick={() => void start()}
            data-testid="production-suggestion-start-btn"
          >
            Create and Direct
          </Button>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Dismiss"
            disabled={starting}
            onClick={() => questId && dismiss(questId)}
            data-testid="production-suggestion-dismiss-btn"
          >
            <CloseRoundedIcon />
          </IconButton>
        </Stack>
      }
    >
      <Typography level="body-sm">
        {isFilm
          ? 'Make this short film in Studio: create a production and let the director storyboard, shoot and cut it.'
          : 'Make this video in Studio: create a production and let the director storyboard, shoot and cut it.'}
      </Typography>
    </Alert>
  );
};

/**
 * Offers to turn a chat request for a video, ad or short film into a Studio production and start Direct on it with
 * the request as the brief. Only shown to users with Productions open. Every turn renders this, so the feature and
 * create hooks run only once the prompt reads as such a request.
 */
const ProductionSuggestionCard = ({ prompt, questId }: ProductionSuggestionCardProps) => {
  const request = detectProductionRequest(prompt);
  return request ? <Suggestion request={request} questId={questId} /> : null;
};

export default ProductionSuggestionCard;
