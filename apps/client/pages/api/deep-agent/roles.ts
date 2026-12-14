import { Request, Response } from 'express';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { listToolbeltProfiles } from '@bike4mind/agents';
// Contributed roles exist only once this module has registered them.
import '@bike4mind/server-utils/deepAgent/contributedToolbelts';
import { canCreateMissions } from '@bike4mind/server-utils/deepAgent/missionAccess';

// Must stay in sync with the role cap in spin.ts and pages/api/agents/[id]/missions.ts,
// so every listed role is one those routes accept.
const MAX_ROLE_LENGTH = 120;

/**
 * GET /api/deep-agent/roles (admin/dev only) - the roles an agent can be enrolled or
 * given a mission under, built-ins first. Feeds the Enroll and New mission role pickers.
 */
// SPA-only, so it stays off the API-key surface like spin.ts.
const handler = baseApi({ auth: 'jwtOnly' })
  .use(rateLimit({ limit: 60, windowMs: 60 * 1000 }))
  .get(async (req: Request, res: Response) => {
    if (!req.user) return res.status(401).json({ error: 'no authenticated user' });
    if (!canCreateMissions(req.user)) {
      return res.status(403).json({ error: 'admin/developer access required' });
    }
    // Contributed profiles are only shape-checked at registration, so description is not
    // guaranteed to be a string at runtime.
    const roles = listToolbeltProfiles()
      .filter(profile => profile.role.length <= MAX_ROLE_LENGTH)
      .map(profile => ({
        role: profile.role,
        description: typeof profile.description === 'string' ? profile.description : '',
      }));
    return res.json({ roles });
  });

export default handler;
