import { z } from 'zod';
import { outboundActionGate } from '@server/auth/assertOutboundActionAllowed';
import { baseApi } from '@server/middlewares/baseApi';
import { convertToOfficialPost } from '@server/services/publish/convertToOfficialPost';
import { PublishServiceError } from '@server/services/publish/publishServiceError';

const MakeOfficialRequestSchema = z.object({
  organizationId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid organization id'),
  slug: z.string().max(200).optional(),
});

/**
 * POST /api/publish/[publicId]/make-official - turn the caller's own page into an official post of an organization
 * they may publish for. One-way, and it makes the page public, so it takes a signed-in session: no API key can call
 * it. See `convertToOfficialPost` for the contract.
 */
const handler = baseApi({ auth: 'jwtOnly' }).post(outboundActionGate(), async (req, res) => {
  if (!req.user?.id) return res.status(401).json({ error: 'Authentication required' });

  const parsed = MakeOfficialRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid request', details: parsed.error.issues });

  try {
    const converted = await convertToOfficialPost({
      user: { id: String(req.user.id), isAdmin: req.user.isAdmin, createdAt: req.user.createdAt },
      logger: req.logger,
      publicId: String(req.query.publicId ?? ''),
      ...parsed.data,
    });
    return res.status(200).json(converted);
  } catch (error) {
    if (!(error instanceof PublishServiceError)) throw error;
    const { errorCode, details } = error.additionalInfo ?? {};
    return res
      .status(error.statusCode)
      .json({ error: error.message, ...(errorCode ? { code: errorCode } : {}), details });
  }
});

export const config = {
  api: { externalResolver: true },
};

export default handler;
