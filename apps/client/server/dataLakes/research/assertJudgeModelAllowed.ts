import type { Request } from 'express';
import { createModelAdmission } from '@bike4mind/server-utils/billing/modelAdmission';
import { resolveRequestBillingOrgId } from '@bike4mind/server-utils/billing/reserveRequestCredits';

/**
 * Applies the model rules for API key calls to the relevance judge a caller picks. Checked when a config is
 * written as well as when a run starts, because a scheduled run has no caller to check. No model means the
 * platform default, and a session picks from a list that is already filtered.
 */
export async function assertJudgeModelAllowed(req: Request, model: string | null | undefined): Promise<void> {
  if (!model || !req.apiKeyInfo) return;
  const admission = await createModelAdmission(req.user!, undefined, false, {
    feature: 'chat',
    viaApiKey: Boolean(req.apiKeyInfo),
    organizationId: resolveRequestBillingOrgId(req),
  });
  await admission.assert(model);
}
