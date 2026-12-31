import { directorStepOn, type StudioDirectorBriefing } from '@bike4mind/common';
import type { ProductionTemplateId } from '@shared/productionTemplates';
import { getLinkedFolder } from '../linkedFolder';
import { openProjectDiscovery } from '../projectDiscovery';
import type { ProductionMediaStore } from '../ProductionMediaStore';
import { scanProjectFolderCached } from '../projectScan';
import { authoredSceneRunner, type AuthoredSceneRunner } from './authoredSceneRunner';
import type { ProductImages } from './productImages';
import { createSceneAuthoring, type SceneAuthoring } from './sceneAuthoring';

/** Set for a production with a look. */
export interface SceneLookContext {
  id: ProductionTemplateId;
  /** The brand kit's; the linked project's own are used when it has none. */
  colors: readonly string[];
  /** Absent when no product image is attached. */
  images?: ProductImages;
}

async function lookColors({ colors }: SceneLookContext, folder: string | null): Promise<readonly string[]> {
  if (colors.length || !folder) return colors;
  return scanProjectFolderCached(folder)
    .then(scan => scan.colors)
    .catch(() => []);
}

/**
 * Whether the director may write this production's scenes for the coming turn, or why its local shots are drawn from
 * templates. Called once per turn, since the attempt caps are counted in what it returns.
 */
export async function sceneAuthoringFor(
  productionId: string,
  localSteps: readonly string[],
  briefing: Pick<StudioDirectorBriefing, 'steps'> | undefined,
  store: Pick<ProductionMediaStore, 'readScenes' | 'writeScenes'> | undefined,
  runner: AuthoredSceneRunner = authoredSceneRunner,
  look?: SceneLookContext
): Promise<{ scenes?: SceneAuthoring; scenesOff?: string; readsLinkedFolder?: true }> {
  // A step keeps its local mode while it is off, and the Direct dialog then says no project files are read.
  const makesClips = localSteps.includes('clips') && !!briefing && directorStepOn(briefing.steps, 'clips');
  if (!makesClips) return { scenesOff: 'animated clips are not set to be made on this computer.' };
  const folder = getLinkedFolder(productionId);
  if (!folder && !look?.images) {
    return { scenesOff: `no project folder is linked${look ? ' and no product image is attached' : ''}.` };
  }
  if (!store) return { scenesOff: 'scenes cannot be saved on this computer.' };
  const { available, reason } = await runner.probe();
  if (!available) return { scenesOff: reason ?? 'scenes cannot be rendered on this computer.' };
  return {
    ...(folder ? { readsLinkedFolder: true } : {}),
    scenes: createSceneAuthoring({
      runner,
      openProject: async () => (folder ? openProjectDiscovery(folder) : null),
      store: {
        read: () => store.readScenes(productionId),
        write: text => store.writeScenes(productionId, text),
      },
      ...(look ? { look: { id: look.id, colors: await lookColors(look, folder) } } : {}),
      ...(look?.images ? { images: look.images } : {}),
    }),
  };
}
