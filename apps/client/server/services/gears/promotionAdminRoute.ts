import type { Request, Response } from 'express';
import type { z } from 'zod';
import { BadRequestError, type AdminAuditAction } from '@bike4mind/common';
import type { IGearPromotionDocument } from '@bike4mind/database/models/content/GearPromotionModel';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { campaignSenderOf } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import {
  ActivateGearPromotionSchema,
  promotionChanges,
  recountGearPromotion,
  transitionGearPromotion,
  type PromotionChange,
  type PromotionTransition,
} from './promotionAdmin';

/** Shared by the routes under pages/api/admin/gear-promotions. */

export const promotionAuditTarget = (promotion: IGearPromotionDocument) => ({
  kind: 'settings' as const,
  id: String(promotion._id ?? promotion.id),
  displayName: `Campaign bonus ${promotion.key}`,
});

export const auditPromotionChange = (req: Request, action: AdminAuditAction, verb: string, change: PromotionChange) =>
  recordAdminActionFromRequest(req, {
    action,
    target: promotionAuditTarget(change.after),
    summary: `${verb} campaign bonus ${change.after.key}`,
    details: {
      campaignRef: change.after.campaignRef,
      status: change.after.status,
      maxSpend: change.after.pool.maxCredits ?? null,
    },
    changes: promotionChanges(change),
  });

/** Parses with `schema`, or throws a 400 naming the first bad field (`field`), as the Reward form expects. */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new BadRequestError(issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid request body', {
    field: issue?.path.map(String).join('.') ?? null,
    issues: parsed.error.issues.map(({ path, message }) => ({ field: path.map(String).join('.'), message })),
  });
}

const TRANSITION_AUDIT: Record<PromotionTransition, { action: AdminAuditAction; verb: string }> = {
  activate: { action: 'settings.gear_promotion.activated', verb: 'activated' },
  pause: { action: 'settings.gear_promotion.paused', verb: 'paused' },
  resume: { action: 'settings.gear_promotion.resumed', verb: 'resumed' },
  end: { action: 'settings.gear_promotion.ended', verb: 'ended' },
};

/** The POST handler of one status route (activate, pause, resume, end). */
export const promotionTransitionHandler = (transition: PromotionTransition) => async (req: Request, res: Response) => {
  const { id } = req.query as { id: string };
  const confirmMaxSpend =
    transition === 'activate' ? parseBody(ActivateGearPromotionSchema, req.body).confirmMaxSpend : undefined;
  const { action, verb } = TRANSITION_AUDIT[transition];
  const { after } = await transitionGearPromotion({
    id,
    transition,
    actor: campaignSenderOf(req).actor,
    userId: req.user.id,
    confirmMaxSpend,
    audit: change => auditPromotionChange(req, action, verb, change),
  });
  return res.json({
    id: String(after._id ?? after.id),
    key: after.key,
    status: after.status,
    maxSpend: after.pool.maxCredits ?? null,
  });
};

/** The POST handler of the recount route: re-counts a running bonus's max spend on the typed confirmation. */
export const promotionRecountHandler = async (req: Request, res: Response) => {
  const { id } = req.query as { id: string };
  const { confirmMaxSpend } = parseBody(ActivateGearPromotionSchema, req.body);
  const { after } = await recountGearPromotion({
    id,
    sender: campaignSenderOf(req),
    confirmMaxSpend,
    audit: change =>
      auditPromotionChange(req, 'settings.gear_promotion.max_spend_recounted', 're-counted max spend of', change),
  });
  return res.json({
    id: String(after._id ?? after.id),
    key: after.key,
    status: after.status,
    recipients: after.pool.recipients ?? null,
    maxSpend: after.pool.maxCredits ?? null,
  });
};
