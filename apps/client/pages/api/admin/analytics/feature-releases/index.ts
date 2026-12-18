import { FeatureRelease } from '@bike4mind/database';
import { featureReleaseInputSchema } from '@client/app/utils/featureAdoption';
import { adminApi } from '@server/middlewares/adminApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

/** Appends one launch, rollout, change or withdrawal entry to a feature's release history. */
export default adminApi({ auth: 'jwtOnly', adminPermissions: { POST: 'settings:manage' } }).post(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const parsed = featureReleaseInputSchema.safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ message: parsed.error.issues[0]?.message ?? 'Invalid release entry.' });
  const { reason, ...entry } = parsed.data;
  const created = await FeatureRelease.create({ ...entry, createdBy: req.user.id });
  await recordAdminActionFromRequest(req, {
    action: 'settings.feature_release.created',
    target: { kind: 'settings', id: String(created._id), displayName: `${entry.feature} ${entry.kind}` },
    summary: `Recorded ${entry.feature} ${entry.kind} effective ${entry.effectiveDay}`,
    reason,
    details: { ...entry },
  });
  return res.status(201).json({ id: String(created._id) });
});

export const config = { api: { externalResolver: true } };
