import { z } from 'zod';
import { FeatureRelease } from '@bike4mind/database';
import { FEATURE_RELEASE_NOTE_MAX } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';

const BodySchema = z.object({ reason: z.string().trim().min(1).max(FEATURE_RELEASE_NOTE_MAX) }).strict();

/** Removes a mistaken history entry; the audit entry keeps what it said. */
export default adminApi({ auth: 'jwtOnly', adminPermissions: { DELETE: 'settings:manage' } }).delete(
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { id } = req.query;
    if (typeof id !== 'string' || !isValidObjectId(id)) return res.status(400).json({ message: 'Invalid entry id.' });
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: 'A reason is required.' });
    const removed = await FeatureRelease.findByIdAndDelete(id).lean();
    if (!removed) return res.status(404).json({ message: 'Release entry not found.' });
    const { feature, kind, effectiveDay, clients, plans, note } = removed;
    await recordAdminActionFromRequest(req, {
      action: 'settings.feature_release.deleted',
      target: { kind: 'settings', id, displayName: `${feature} ${kind}` },
      summary: `Removed ${feature} ${kind} effective ${effectiveDay}`,
      reason: parsed.data.reason,
      details: { feature, kind, effectiveDay, clients, plans, note },
    });
    return res.status(204).end();
  }
);

export const config = { api: { externalResolver: true } };
