// Several models reason for minutes without streaming any of it, so a turn can be busy, or be
// stopped, with nothing on screen. These rules decide when to say so.
import { AWAITING_MODEL_STATUS, type IChatHistoryItem } from '@bike4mind/common';
import { OPTIMISTIC_GENERATING_STATUS } from '@client/app/hooks/chatCompletionState';

type Turn = Partial<
  Pick<
    IChatHistoryItem,
    | 'status'
    | 'reply'
    | 'replies'
    | 'images'
    | 'videos'
    | 'videoJobIds'
    | 'generationJobs'
    | 'deepResearchState'
    | 'promptMeta'
  >
>;

/** Raw text counts, reasoning included: a reader who can see the model think is not looking at a blank turn. */
const hasProducedNothing = (turn: Turn): boolean =>
  ![turn.reply, ...(turn.replies ?? [])].some(text => text?.trim()) &&
  !turn.promptMeta?.functionCalls?.length &&
  !turn.images?.length &&
  !turn.videos?.length &&
  !turn.generationJobs?.length &&
  !turn.videoJobIds?.length &&
  !turn.deepResearchState;

/** Media turns record their model type; the wait there is rendering, not reasoning. */
const isMediaTurn = (turn: Turn): boolean => (turn.promptMeta?.model?.type ?? 'text') !== 'text';

/** The send path's placeholder counts: a first turn can miss the server's status frame and keep it throughout. */
export const namesNoOtherWork = (statusMessage: string | null | undefined): boolean =>
  !statusMessage || statusMessage === AWAITING_MODEL_STATUS || statusMessage === OPTIMISTIC_GENERATING_STATUS;

/** The model has the request and has shown nothing yet. A status naming other work (a retry, a tool) wins. */
export const isThinkingSilently = (turn: Turn, statusMessage: string | null | undefined): boolean =>
  turn.status === 'running' && namesNoOtherWork(statusMessage) && !isMediaTurn(turn) && hasProducedNothing(turn);

/** Voice is excluded: a spoken exchange that got no reply is stored as stopped though nobody stopped it. */
export const wasStoppedBeforeReply = (turn: Turn): boolean =>
  turn.status === 'stopped' &&
  turn.promptMeta?.session?.inputMode !== 'voice' &&
  !isMediaTurn(turn) &&
  hasProducedNothing(turn);
