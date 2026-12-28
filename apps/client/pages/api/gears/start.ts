import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { z } from 'zod';
import { emitGearStarted } from '@server/analytics/gearEvents';
import { GEAR_KINDS } from '@server/services/gears/catalog';
import { GEAR_KEYS } from '@client/lib/gears/keys';

/**
 * POST /api/gears/start - the user pressed a gear's call to action.
 *
 * Analytics only: it stores nothing and unlocks nothing, so a hand-made request earns nothing. The
 * other two steps of the gear funnel come from the server's own checks (server/analytics/gearEvents.ts).
 */
const BodySchema = z.object({ key: z.enum(GEAR_KEYS) });

// jwtOnly: the button is pressed by a person in the app, never by an API key.
const handler = baseApi({ auth: 'jwtOnly', maxBodySize: 1024 }).post(
  asyncHandler(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ error: 'Authentication required' });
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request' });
    await emitGearStarted(req, parsed.data.key, GEAR_KINDS[parsed.data.key]);
    return res.status(204).end();
  })
);

export const config = {
  api: { externalResolver: true },
};

export default handler;
