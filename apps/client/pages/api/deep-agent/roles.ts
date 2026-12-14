import { Request, Response } from 'express';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { listToolbeltProfiles } from '@bike4mind/agents';
// Contributed roles exist only once this module has registered them.
import '@bike4mind/server-utils/deepAgent/contributedToolbelts';
import { canCreateMissions } from '@bike4mind/server-utils/deepAgent/missionAccess';

/**
 * GET /api/deep-agent/roles (admin/dev only) - the roles an agent can be enrolled or
 * given a mission under, built-ins first. Feeds the Enroll and New mission role pickers.
 */
const handler = baseApi()
  .use(rateLimit({ limit: 60, windowMs: 60 * 1000 }))
  .get(async (req: Request, res: Response) => {
    if (!req.user) return res.status(401).json({ error: 'no authenticated user' });
    if (!canCreateMissions(req.user)) {
      return res.status(403).json({ error: 'admin/developer access required' });
    }
    const roles = listToolbeltProfiles().map(profile => ({
      role: profile.role,
      description: profile.description ?? '',
    }));
    return res.json({ roles });
  });

export default handler;
