import type { ProductionTemplateId } from '@shared/productionTemplates';
import type { ProductionContextFile } from '@shared/productions';
import type { MediaApiClient } from '../../media/MediaApiClient';
import type { ProductionMediaStore } from '../ProductionMediaStore';
import type { ProductionsClient } from '../ProductionsClient';
import { getProjectRefs } from '../projectRefs';
import { savedProductIds } from '../registerDirect';
import { createProductImages, type ProductImageRef } from './productImages';
import type { SceneLookContext } from './sceneContext';

export interface SceneLookDeps {
  client: Pick<ProductionsClient, 'get'>;
  files: Pick<MediaApiClient, 'getFile' | 'fetchGenerated'>;
  /** The product context remembered on this computer. */
  contextFiles(): Promise<ProductionContextFile[]>;
  /** Absent when nothing can be kept here, which leaves the images out. */
  store?: Pick<ProductionMediaStore, 'productImagesDirectory'>;
  warn(message: string): void;
}

/** The look of a production with its brand colours and every product image the user gave it. */
export async function sceneLookFor(
  productionId: string,
  id: ProductionTemplateId,
  { client, files, contextFiles, store, warn }: SceneLookDeps
): Promise<SceneLookContext> {
  const [production, context] = await Promise.all([
    client.get(productionId).catch((error: unknown) => {
      warn(`DIRECT: could not read the brand kit for the look: ${String(error)}`);
      return undefined;
    }),
    contextFiles().catch((error: unknown) => {
      warn(`DIRECT: could not read the product context for the look: ${String(error)}`);
      return [];
    }),
  ]);
  const colors = production?.brandKit.colors ?? [];
  if (!store) return { id, colors };
  const productIds = production ? savedProductIds(production) : [];
  const { screens, logo } = getProjectRefs(productionId);
  const names = new Map(context.map(file => [file.fileId, file.name]));
  const logos = [production?.brandKit.logoFileId, logo].filter(fileId => typeof fileId === 'string');
  const refs: ProductImageRef[] = [
    ...logos.map(fileId => ({ fileId, name: 'Logo', logo: true })),
    ...productIds.map((fileId, index) => ({ fileId, name: names.get(fileId) ?? `Product image ${index + 1}` })),
    // An image once put on the production and since removed there is gone from the context too.
    ...context
      .filter(file => file.image && (!file.saved || productIds.includes(file.fileId)))
      .map(({ fileId, name }) => ({ fileId, name })),
    ...screens.map((fileId, index) => ({ fileId, name: `Project page screenshot ${index + 1}` })),
  ];
  if (!refs.length) return { id, colors };
  return { id, colors, images: createProductImages(refs, files, () => store.productImagesDirectory(productionId)) };
}
