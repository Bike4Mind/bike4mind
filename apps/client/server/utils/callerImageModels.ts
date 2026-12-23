import type { IUserDocument } from '@bike4mind/common';
import { getImageModelAvailabilityDeps } from '@bike4mind/server-utils/generationJobs/modelAvailability';
import { listUsableImageModels } from '@bike4mind/server-utils/imageGenerations/listUsableImageModels';
import { filterAdmittedMediaModels } from '@bike4mind/server-utils/billing/assertMediaModelAdmission';
import { getCallerModelList, type CallerModelListOptions } from './callerModelList';

/**
 * The image models this user can run as jobs right now, best first. Shared by GET /api/v1/image-models and the
 * core tutorials' usable-model check, so a tutorial is offered exactly when Studio would let the user generate.
 */
export async function listCallerImageModels(
  user: IUserDocument,
  logger: { log: (message: string) => void },
  options: CallerModelListOptions = {}
) {
  // The caller's model list carries what the catalog cannot: admin-disabled, deprecated and plan-locked models.
  const { models } = await getCallerModelList(user, logger, options);
  const offered = models.filter(model => model.type === 'image' && !model.disabled);
  return filterAdmittedMediaModels(
    user,
    await listUsableImageModels(user.id, offered, getImageModelAvailabilityDeps()),
    options.organizationId,
    { feature: 'image', viaApiKey: options.viaApiKey }
  );
}
