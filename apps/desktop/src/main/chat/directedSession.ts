import { buildDirectorSystemContext, studioDirectorBriefing, type StudioDirectorBriefing } from '@bike4mind/common';
import type { CompletionMessage } from './completions';
import type { ProductionToolContext } from './tools/productionTools';

/**
 * A session the Direct button started (ChatSession.productionId) runs every turn as the director: the production
 * tools are offered and the director context joins the system message. The desktop half of
 * apps/workers/src/queueHandlers/agentExecutor.directedSession.ts; kept pure so it is testable without ChatService.
 */

/**
 * The production's template, tone, length and steps, read fresh each turn so a brief edit reaches the next turn.
 * Undefined when it cannot be read, which directs it as an ad, as the web executor does.
 */
export async function loadDirectorBriefing(
  production: Pick<ProductionToolContext, 'client' | 'compositionId'>,
  warn: (message: string) => void
): Promise<StudioDirectorBriefing | undefined> {
  try {
    return studioDirectorBriefing(await production.client.get(production.compositionId));
  } catch (error) {
    warn(`CHAT: could not read the directed production; directing it as an ad: ${String(error)}`);
    return undefined;
  }
}

/**
 * Desktop only: Direct runs as one local turn, so the director carries the work through to the cut rather than
 * handing back between steps.
 */
export const DIRECT_ONE_TURN_RULE =
  'When a message asks for a new or changed cut, carry the work through to production_assemble in this one ' +
  'turn: production_storyboard, ' +
  'production_generate_shot, production_add_audio (unless every sound step is off), then production_assemble. ' +
  'Never stop part way to ask whether to continue, and never end the turn while a tool reports jobs still ' +
  'running; call it again with the same arguments instead. An approval card for a paid step is answered inside ' +
  'the turn, so it is no reason to stop. Once production_assemble succeeds, the user can play the cut ' +
  'right in the chat, and its Export button opens the editor to export it.';

/**
 * The system message with the director context appended to its per-session tail, after everything sessions share,
 * so the cached prefix is untouched. Unchanged for an undirected session. `projectKit` (projectKit.ts) is added for
 * a production linked to a project folder. `localScenes`: the key frames are rendered scenes, not generated images.
 */
export function withDirectorContext(
  message: CompletionMessage,
  compositionId: string | undefined,
  briefing: StudioDirectorBriefing | undefined,
  localSteps: readonly string[] = [],
  linkedFolder?: string | null,
  projectKit?: string,
  localScenes = false
): CompletionMessage {
  if (!compositionId || typeof message.content !== 'string') return message;
  const local = localSteps.length > 0 ? ` ${directLocalStepsRule(localSteps)}` : '';
  const scenesRule = briefing?.template === 'short_film' ? LOCAL_FILM_SCENES_RULE : LOCAL_SCENES_RULE;
  const scenes = localScenes ? ` ${scenesRule}` : '';
  const folderLine = linkedFolder
    ? ` The user linked a project folder on this computer as product context: ${linkedFolder}. You have no file ` +
      (projectKit
        ? 'access to it, so do not try to read it; the project kit below holds what was read from it for you.'
        : 'access to it, so do not try to read it.')
    : '';
  const kit = projectKit ? `\n\n${projectKit}` : '';
  return {
    ...message,
    content: `${message.content}\n\n${buildDirectorSystemContext(compositionId, briefing)} ${DIRECT_ONE_TURN_RULE}${folderLine}${local}${scenes}${kit}`,
  };
}

const DRAWN_AS_SCENES =
  'The shots are drawn on this computer as motion graphics, not generated pictures: only on-screen text, the logo, ' +
  "the product's brand colors and its real screenshots in an app window can appear. People, places, objects, camera " +
  'moves and abstract imagery cannot be drawn, so plan none, whatever the tools say about image prompts. ';

/** A film has no hook or call to action, so it is told only what can be drawn. */
export const LOCAL_FILM_SCENES_RULE =
  DRAWN_AS_SCENES +
  'Tell the story through the narration lines as on-screen text. Start each line with a complete phrase of at most 9 ' +
  'words, because it becomes the headline. In prompt, write only the words the shot shows.';

/** Must match what sceneStyle.ts draws: the template from `intent`, the headline from the voice line, screens by position. */
export const LOCAL_SCENES_RULE =
  DRAWN_AS_SCENES +
  'Set intent to "hook" for the opening text shot, "feature" for each shot that shows a product screen and "call to ' +
  'action" for the logo end card. Use one feature shot per real screen; shot N shows screen N, starting over after ' +
  'the last one. Product images in the brand kit are used before screens from the project folder. With no screen ' +
  'available, make feature shots plain text about real features and never describe an interface. Start each voice ' +
  'line with a complete phrase of at most 9 words, because it becomes the headline. In prompt, write only which ' +
  'screen and copy the shot shows.';

/** Told only when some step runs locally, so a cloud-only production's prompt is unchanged. */
export const directLocalStepsRule = (localSteps: readonly string[]): string =>
  `These steps run on the user's computer and spend no credits: ${localSteps.join(', ')}. ` +
  'Do not warn about credits for them; they show no approval card. A local step that fails is reported per shot; ' +
  'carry on with the rest.';
