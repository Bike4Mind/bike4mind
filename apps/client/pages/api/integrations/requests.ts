import { requestWorkingOrganizationId } from '@bike4mind/server-utils/organizations/requestWorkingOrganization';
import { z } from 'zod';
import { requestableIntegrationIds, type IntegrationId } from '@bike4mind/common';
import { integrationRequestRepository } from '@bike4mind/database';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { configuredOAuthPresetIds } from '@bike4mind/server-utils/mcpConnections/oauth/presetClients';

/**
 * /api/integrations/requests - demand capture for the roadmap cards on /integrations.
 *
 * GET    -> { counts: { [plannedId]: number }, mine: plannedId[], configuredPresets: presetId[] }
 * POST   { integrationId } -> records the caller's request; repeating it is a no-op
 * DELETE ?integrationId=   -> withdraws the caller's request
 *
 * Only ids that are planned on this deployment are accepted, so a request can never be filed
 * against a live integration or an arbitrary string. An OAuth preset is planned until an admin saves
 * a client for it; `configuredPresets` tells the gallery which ones have one, by id only. Session-only
 * (`jwtOnly`): this is a click in the gallery, not something an API key needs.
 */
const IntegrationIdSchema = z.object({ integrationId: z.string().max(64) });

/** The requested id when it is on this deployment's roadmap, else undefined. */
async function parseRequestableId(input: unknown): Promise<IntegrationId | undefined> {
  const parsed = IntegrationIdSchema.safeParse(input);
  if (!parsed.success) return undefined;
  return requestableIntegrationIds(await configuredOAuthPresetIds()).find(id => id === parsed.data.integrationId);
}

const ONE_MINUTE_MS = 60 * 1000;
// Generous for a page that reads once and toggles a few buttons; tight enough that one caller
// cannot churn the collection.
export const INTEGRATION_REQUESTS_RATE_LIMIT = 60;

const handler = baseApi({ auth: 'jwtOnly' })
  .use(rateLimit({ limit: INTEGRATION_REQUESTS_RATE_LIMIT, windowMs: ONE_MINUTE_MS, bucket: 'integration-requests' }))
  .get(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required' });

    const configuredPresets = await configuredOAuthPresetIds();
    const requestable = requestableIntegrationIds(configuredPresets);
    // Rows for an id later promoted out of the roadmap stay in the collection but are never counted here.
    const [counts, requested] = await Promise.all([
      integrationRequestRepository.countsByIntegration(requestable),
      integrationRequestRepository.requestedBy(String(userId)),
    ]);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ counts, mine: requestable.filter(id => requested.includes(id)), configuredPresets });
  })
  .post(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const integrationId = await parseRequestableId(req.body);
    if (!integrationId) return res.status(400).json({ error: 'Invalid integrationId' });

    const organizationId = (await requestWorkingOrganizationId(req)) ?? null;
    await integrationRequestRepository.request(String(userId), integrationId, organizationId);
    return res.status(204).end();
  })
  .delete(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const integrationId = await parseRequestableId(req.query);
    if (!integrationId) return res.status(400).json({ error: 'Invalid integrationId' });

    await integrationRequestRepository.withdraw(String(userId), integrationId);
    return res.status(204).end();
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
