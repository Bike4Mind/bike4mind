import { ADMIN_ASSISTANT_SURFACE, AdminAiConfigSchema, type ISessionDocument } from '@bike4mind/common';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';

type SurfaceSession = Pick<ISessionDocument, 'surface'> | null | undefined;

/**
 * Whether the admin AI settings let the platform pay for admin assistant turns, the same switches
 * createAdminAssistantBudget reads (packages/server-utils/src/admin/ai/adminAssistantBudget.ts).
 * Only admins receive adminAiConfig; anyone else reads the default, which is off.
 */
export const useAdminAssistantPlatformPays = (): boolean => {
  const parsed = AdminAiConfigSchema.safeParse(useGetSettingsValue('adminAiConfig'));
  return parsed.success && parsed.data.enabled && parsed.data.features.adminAssistant.enabled;
};

const isPlatformPaidSession = (session: SurfaceSession, platformPays: boolean): boolean =>
  platformPays && session?.surface === ADMIN_ASSISTANT_SURFACE;

/**
 * Whether the chat panel must not offer a model switch for this session. A platform-paid admin
 * assistant turn runs on the model set in the admin AI settings, which the server enforces
 * (ChatCompletionProcess), so every model-switch entry point in the panel checks this rather than its
 * own surface test. With platform pay off the server runs the panel's model, so nothing is locked.
 */
export const isModelLocked = (session: SurfaceSession, platformPays: boolean): boolean =>
  isPlatformPaidSession(session, platformPays);

/**
 * Whether the panel must not gate sending on the user's own credits for this session. Only a
 * platform-paid admin assistant qualifies; the server still decides per turn (chatPayer.ts) and, when
 * the platform does not pay, refuses an unfunded turn with its own message.
 */
export const isOwnCreditGateWaived = (session: SurfaceSession, platformPays: boolean): boolean =>
  isPlatformPaidSession(session, platformPays);
