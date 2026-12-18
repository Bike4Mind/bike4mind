import { z } from 'zod';
import {
  ApiKeyScope,
  EmailJobStatus,
  isOnSlot,
  nextSlotOccurrence,
  rescheduleToSlot,
  WeeklySendSlotSchema,
  type WeeklySendSlot,
} from '@bike4mind/common';
import { emailJobRepository, withTransaction } from '@bike4mind/database';
import { AdminSettings } from '@bike4mind/database/infra';
import { invalidateSettingsCache } from '@bike4mind/utils';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { recordAdminSettingChange } from '@bike4mind/server-utils/utils/adminSettingsAudit';

// The Email Marketing weekly send slot. Same permissions as the campaign routes rather than the generic
// /api/settings routes, so every admin who can see campaigns can see the slot.
const SETTING_KEY = 'emailCampaignWeeklySlot';

const UpdateWeeklySlotSchema = z.object({
  slot: WeeklySendSlotSchema.nullable(),
  moveCampaignIds: z.array(z.string().min(1)).max(100).optional(),
});

export type WeeklySlotCampaign = { id: string; name: string; scheduledAt: string; onSlot: boolean };
export type WeeklySlotSkip = { id: string; name?: string; reason: 'not_scheduled' | 'changed' };

async function readSlot(): Promise<WeeklySendSlot | null> {
  const row = await AdminSettings.findOne({ settingName: SETTING_KEY }).lean();
  if (!row || row.settingValue == null) return null;
  const parsed = WeeklySendSlotSchema.safeParse(
    typeof row.settingValue === 'string' ? JSON.parse(row.settingValue) : row.settingValue
  );
  if (!parsed.success) {
    throw new Error(`Stored ${SETTING_KEY} is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}

function slotResponse(slot: WeeklySendSlot | null, now: Date) {
  return { slot, nextOccurrence: slot ? nextSlotOccurrence(slot, now).toISOString() : null };
}

const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { GET: 'support:read', PUT: 'settings:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(async (_req, res) => {
    const slot = await readSlot();
    const scheduled = await emailJobRepository.findScheduled();
    const scheduledCampaigns: WeeklySlotCampaign[] = scheduled
      .filter(job => job.scheduledAt)
      .map(job => ({
        id: job.id,
        name: job.name,
        scheduledAt: new Date(job.scheduledAt!).toISOString(),
        onSlot: slot ? isOnSlot(slot, new Date(job.scheduledAt!)) : false,
      }));
    return res.json({ ...slotResponse(slot, new Date()), scheduledCampaigns });
  })
  .put(async (req, res) => {
    const parsed = UpdateWeeklySlotSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('; '));
    }
    const { slot, moveCampaignIds = [] } = parsed.data;

    await withTransaction(async () => {
      const existing = await AdminSettings.findOne({ settingName: SETTING_KEY }).lean();
      if (slot) {
        await AdminSettings.findOneAndUpdate(
          { settingName: SETTING_KEY },
          { $set: { settingValue: slot } },
          { upsert: true, returnDocument: 'after', runValidators: true }
        );
      } else {
        await AdminSettings.deleteOne({ settingName: SETTING_KEY }, { hardDelete: true });
      }
      await recordAdminSettingChange(req, {
        settingName: SETTING_KEY,
        before: existing?.settingValue ?? null,
        after: slot,
      });
    });
    invalidateSettingsCache(SETTING_KEY);

    const moved: WeeklySlotCampaign[] = [];
    const skipped: WeeklySlotSkip[] = [];
    if (slot) {
      const now = new Date();
      for (const id of moveCampaignIds) {
        const job = await emailJobRepository.findById(id);
        if (!job || job.status !== EmailJobStatus.SCHEDULED || !job.scheduledAt) {
          skipped.push({ id, name: job?.name, reason: 'not_scheduled' });
          continue;
        }
        const previous = new Date(job.scheduledAt);
        const scheduledAt = rescheduleToSlot(slot, previous, now);
        const updated = await emailJobRepository.claimForReschedule(id, job.updatedAt, scheduledAt);
        if (!updated) {
          skipped.push({ id, name: job.name, reason: 'changed' });
          continue;
        }
        await recordAdminActionFromRequest(req, {
          action: 'email.job.rescheduled',
          target: { kind: 'settings', id, displayName: job.name },
          summary: `moved email job ${job.name} to the weekly send slot`,
          details: { from: previous.toISOString(), to: scheduledAt.toISOString() },
        });
        moved.push({ id, name: job.name, scheduledAt: scheduledAt.toISOString(), onSlot: true });
      }
    }

    return res.json({ ...slotResponse(slot, new Date()), moved, skipped });
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
