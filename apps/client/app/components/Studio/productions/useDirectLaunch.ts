import { useCallback } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  DIRECTOR_TOOLS,
  buildDirectorSystemContext,
  randomUuid,
  type IResolvedPromptDispatch,
  type StudioDirectorBriefing,
} from '@bike4mind/common';
import { updateSessionsQueryData } from '@client/app/hooks/data/sessions';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { generateNewSession } from '@client/app/utils/sessionsAPICalls';

const SESSION_NAME_BRIEF_LENGTH = 40;

export type DirectLaunchInput = {
  compositionId: string;
  brief: string;
  briefing?: StudioDirectorBriefing;
  /** Launch-specific lines appended to the prompt (product photo, characters, a re-direct). */
  extraLines?: readonly string[];
};

/**
 * Starts a Direct run: a new notebook whose first message runs in agent mode with the director tools and context,
 * then opens the production with that notebook in its chat panel. Shared by the production editor's Direct button
 * and the chat's production suggestion.
 */
export const useDirectLaunch = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setProgrammaticLaunch = useChatInput(state => state.setProgrammaticLaunch);

  return useCallback(
    async ({ compositionId, brief, briefing, extraLines = [] }: DirectLaunchInput) => {
      const session = await generateNewSession(`Direct: ${brief.slice(0, SESSION_NAME_BRIEF_LENGTH)}`);
      updateSessionsQueryData(queryClient, 'write', session);
      const promptContent = [
        `Direct this production: ${brief}`,
        // The executor re-injects the director context on every turn of the marked session; the visible id is a
        // second anchor the model can quote back.
        `Production id: ${compositionId}`,
        'On every turn, change it only through the production tools, and report only what their results show.',
        ...extraLines,
      ].join('\n');
      const dispatch: IResolvedPromptDispatch = {
        promptId: 'production-direct',
        dispatchNonce: randomUuid(),
        promptContent,
        promptName: 'Direct production',
        isHidden: false,
        requiredTools: [...DIRECTOR_TOOLS],
        systemContext: buildDirectorSystemContext(compositionId, briefing),
        forceAgent: true,
        sessionId: session.id,
        // Marks the notebook as directed, so a follow-up turn stays in agent mode with the production tools.
        productionCompositionId: compositionId,
      };
      setProgrammaticLaunch(dispatch);
      // The editor locks while the run edits the production (useDirectedProductionRun), so it can stay open.
      await navigate({
        to: '/studio/productions/$compositionId',
        params: { compositionId },
        search: { direct: session.id },
      });
      return session;
    },
    [navigate, queryClient, setProgrammaticLaunch]
  );
};
