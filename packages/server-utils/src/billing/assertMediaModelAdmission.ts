import { withholdAdminRole } from '../auth/apiKeyAdminScope';
import {
  NotFoundError,
  type FreeTierCall,
  type FreeTierFeature,
  type IUserDocument,
  type ModelBackend,
} from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { createModelAdmission } from './modelAdmission';

type MediaModelCall = FreeTierCall & { featureAdminRoleWithheld?: boolean };

/** Shared by media services so API, tool and queue callers enforce the same admission rule. */
export async function assertMediaModelAdmission(
  user: string | IUserDocument,
  modelId: string,
  adminRoleWithheld?: boolean,
  organizationId?: string | null,
  orgModelBackend?: ModelBackend | null,
  call?: MediaModelCall
): Promise<void> {
  const loaded = typeof user === 'string' ? await userRepository.findById(user) : user;
  if (!loaded) throw new NotFoundError('User not found');
  const admission = await createModelAdmission(
    adminRoleWithheld ? withholdAdminRole(loaded) : loaded,
    undefined,
    false,
    { ...call, organizationId }
  );
  await admission.assert(modelId, { orgModelBackend });
}

/** Who a media model listing is for: the org the work bills, and whether the admin role is withheld. */
export type MediaModelCaller = { organizationId?: string | null; adminRoleWithheld?: boolean };

/** assertMediaModelAdmission's rule as a yes/no, for a caller that skips a model rather than refusing the request. */
export async function isMediaModelAdmitted(
  userId: string,
  modelId: string,
  adminRoleWithheld?: boolean,
  organizationId?: string | null,
  orgModelBackend?: ModelBackend | null,
  call?: MediaModelCall
): Promise<boolean> {
  const loaded = await userRepository.findById(userId);
  if (!loaded) return false;
  const admission = await createModelAdmission(
    adminRoleWithheld ? withholdAdminRole(loaded) : loaded,
    undefined,
    false,
    { ...call, organizationId }
  );
  return admission.admits(modelId, { orgModelBackend });
}

export async function filterAdmittedMediaModels<Model extends { id: string }>(
  user: IUserDocument,
  models: Model[],
  organizationId?: string | null,
  call?: FreeTierCall
): Promise<Model[]> {
  const admission = await createModelAdmission(user, undefined, false, { ...call, organizationId });
  const admitted = await Promise.all(models.map(model => admission.admits(model.id)));
  return models.filter((_model, index) => admitted[index]);
}

/** assertMediaModelAdmission and isMediaModelAdmitted under one feature's free-tier rule, for service wiring. */
export function mediaModelAdmissionFor(feature: FreeTierFeature, featureAdminRoleWithheld?: boolean) {
  const call = (viaApiKey?: boolean): MediaModelCall => ({
    feature,
    viaApiKey,
    ...(featureAdminRoleWithheld && { featureAdminRoleWithheld }),
  });
  return {
    assert: (
      user: string | IUserDocument,
      modelId: string,
      adminRoleWithheld?: boolean,
      organizationId?: string | null,
      orgModelBackend?: ModelBackend | null,
      viaApiKey?: boolean
    ): Promise<void> =>
      assertMediaModelAdmission(user, modelId, adminRoleWithheld, organizationId, orgModelBackend, call(viaApiKey)),
    isAdmitted: (
      userId: string,
      modelId: string,
      adminRoleWithheld?: boolean,
      organizationId?: string | null,
      orgModelBackend?: ModelBackend | null,
      viaApiKey?: boolean
    ): Promise<boolean> =>
      isMediaModelAdmitted(userId, modelId, adminRoleWithheld, organizationId, orgModelBackend, call(viaApiKey)),
  };
}
