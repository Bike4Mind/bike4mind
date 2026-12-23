/**
 * Maps a one-click Studio action to the production tool call it runs, and the tool's result to the route's response.
 * The tool arguments are the ones production_generate_shot and production_add_audio take
 * (b4m-core/services/src/llm/tools/implementation/production); keep them in sync.
 */
import {
  PRODUCTION_ACTION_SFX_MAX,
  PRODUCTION_ACTION_TAKES,
  isStudioLocalFileId,
  type ProductionAction,
  type ProductionActionResponse,
  type StudioCompositionContent,
} from '@bike4mind/common';

const MUSIC_PROMPT_MAX = 1000;
const SFX_PROMPT_MAX = 500;

export type ProductionToolCall =
  | { tool: 'production_generate_shot'; args: Record<string, unknown> }
  | { tool: 'production_add_audio'; args: Record<string, unknown> };

export class ProductionActionRefusal extends Error {}

type Composition = Pick<StudioCompositionContent, 'brief' | 'shots'> & { id: string };

export const musicPromptFor = ({ brief }: Pick<Composition, 'brief'>): string =>
  (
    'Instrumental background music' +
    (brief.tone ? `, ${brief.tone} mood` : '') +
    (brief.summary ? `, for a video about: ${brief.summary}` : '') +
    '.'
  ).slice(0, MUSIC_PROMPT_MAX);

export const soundEffectPromptFor = (shot: Composition['shots'][number]): string =>
  `Short, subtle sound effect for this scene: ${shot.description || shot.prompt || shot.title}`.slice(
    0,
    SFX_PROMPT_MAX
  );

/** Throws ProductionActionRefusal when the production is not ready for the action. */
export function toolCallFor(action: ProductionAction, composition: Composition): ProductionToolCall {
  const compositionId = composition.id;
  if (action.kind === 'regenerate_shot' || action.kind === 'animate_shot') {
    const shot = composition.shots.find(candidate => candidate.id === action.shotId);
    if (!shot) throw new ProductionActionRefusal('That shot is no longer in the production.');
    if (action.kind === 'regenerate_shot') {
      if (!shot.prompt) throw new ProductionActionRefusal('Give this shot a prompt before regenerating it.');
      return {
        tool: 'production_generate_shot',
        args: {
          compositionId,
          shotIds: [shot.id],
          retake: true,
          takesPerShot: PRODUCTION_ACTION_TAKES,
          animate: false,
        },
      };
    }
    if (!shot.chosenFileId) throw new ProductionActionRefusal('Choose a take for this shot before animating it.');
    if (isStudioLocalFileId(shot.chosenFileId)) {
      throw new ProductionActionRefusal(
        'This take is only on the computer that made it, so it cannot be animated with credits. Animate it with Direct set to generate clips locally, or make the take with credits.'
      );
    }
    return {
      tool: 'production_generate_shot',
      args: {
        compositionId,
        shotIds: [shot.id],
        animate: true,
        reanimate: true,
      },
    };
  }
  if (composition.shots.length === 0) throw new ProductionActionRefusal('Add shots before adding audio.');
  if (action.kind === 'regenerate_voiceover') {
    if (!composition.shots.some(shot => shot.voiceLine))
      throw new ProductionActionRefusal('No shot has a voice line to speak.');
    return {
      tool: 'production_add_audio',
      args: { compositionId, voiceover: true, replace: ['voiceover'] },
    };
  }
  if (action.kind === 'change_music') {
    return {
      tool: 'production_add_audio',
      args: { compositionId, voiceover: false, music: { prompt: musicPromptFor(composition) }, replace: ['music'] },
    };
  }
  return {
    tool: 'production_add_audio',
    args: {
      compositionId,
      voiceover: false,
      soundEffects: composition.shots
        .slice(0, PRODUCTION_ACTION_SFX_MAX)
        .map(shot => ({ shotId: shot.id, prompt: soundEffectPromptFor(shot) })),
      replace: ['soundEffects'],
    },
  };
}

const TOOL_ERROR_PREFIX = 'Error: ';
// describeProductionError's text for a fault it did not expect (production/shared.ts): it carries the internal error
// and an instruction for the model, neither of which belongs in front of the user.
const UNEXPECTED_FAULT_PREFIX = 'this step failed unexpectedly';
export const UNEXPECTED_FAULT_MESSAGE = 'This action failed unexpectedly. Try it again in a moment.';

type ToolResult = {
  pending?: boolean;
  notes?: string[];
  note?: string;
  shots?: { problem?: string }[];
};

/** The route's answer for a tool result; a tool error string comes back as a refusal. */
export function readToolResult(raw: string): ProductionActionResponse {
  if (raw.startsWith(TOOL_ERROR_PREFIX)) {
    const message = raw.slice(TOOL_ERROR_PREFIX.length);
    throw new ProductionActionRefusal(message.startsWith(UNEXPECTED_FAULT_PREFIX) ? UNEXPECTED_FAULT_MESSAGE : message);
  }
  const result = JSON.parse(raw) as ToolResult;
  if (result.pending) return { status: 'pending' };
  const problems = [
    ...(result.shots ?? []).flatMap(shot => (shot.problem ? [shot.problem] : [])),
    ...(result.note ? [result.note] : []),
    ...(result.notes ?? []),
  ];
  return { status: 'done', ...(problems.length > 0 && { message: problems.join(' ') }) };
}
