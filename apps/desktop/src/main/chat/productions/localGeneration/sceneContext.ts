import { directorStepOn, type StudioDirectorBriefing } from '@bike4mind/common';
import { getLinkedFolder } from '../linkedFolder';
import { openProjectDiscovery } from '../projectDiscovery';
import type { ProductionMediaStore } from '../ProductionMediaStore';
import { authoredSceneRunner, type AuthoredSceneRunner } from './authoredSceneRunner';
import { createSceneAuthoring, type SceneAuthoring } from './sceneAuthoring';

/**
 * Whether the director may write this production's scenes for the coming turn, or why its local shots are drawn from
 * templates. Called once per turn, since the attempt caps are counted in what it returns.
 */
export async function sceneAuthoringFor(
  productionId: string,
  localSteps: readonly string[],
  briefing: Pick<StudioDirectorBriefing, 'steps'> | undefined,
  store: Pick<ProductionMediaStore, 'readScenes' | 'writeScenes'> | undefined,
  runner: AuthoredSceneRunner = authoredSceneRunner
): Promise<{ scenes?: SceneAuthoring; scenesOff?: string }> {
  // A step keeps its local mode while it is off, and the Direct dialog then says no project files are read.
  const makesClips = localSteps.includes('clips') && !!briefing && directorStepOn(briefing.steps, 'clips');
  if (!makesClips) return { scenesOff: 'animated clips are not set to be made on this computer.' };
  const folder = getLinkedFolder(productionId);
  if (!folder) return { scenesOff: 'no project folder is linked.' };
  if (!store) return { scenesOff: 'scenes cannot be saved on this computer.' };
  const { available, reason } = await runner.probe();
  if (!available) return { scenesOff: reason ?? 'scenes cannot be rendered on this computer.' };
  return {
    scenes: createSceneAuthoring({
      runner,
      openProject: () => openProjectDiscovery(folder),
      store: {
        read: () => store.readScenes(productionId),
        write: text => store.writeScenes(productionId, text),
      },
    }),
  };
}
