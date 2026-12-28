import type { Request } from 'express';
import {
  ADMIN_AUDIT_CREDIT_GRANT_ACTIONS,
  ADMIN_AUDIT_DEFAULT_CRITICAL_GRANT_CREDITS,
  ADMIN_AUDIT_DEFAULT_DAILY_GRANT_CREDITS,
  AdminActionReasonSchema,
  BadRequestError,
  CreditHolderType,
  ForbiddenError,
  isCreditBalanceCapExceededError,
  type AdminAuditAction,
  type AuditActor,
  type AuditEntry,
  type AuditTarget,
  type StoredAuditContext,
} from '@bike4mind/common';
import { adminAuditLogRepository } from '@bike4mind/database/models/infra/admin/AdminAuditLogModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import * as adminAuditService from '@bike4mind/services/adminAuditService';
import { getClientIp } from './ip';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { Logger } from '@bike4mind/observability';
import { recordOrganizationAuditEvent, organizationLifecycleAuditActions } from './organizationAudit';

// A hand-written slice of the client's augmented Express.User (apps/client/global.d.ts). Keep in sync:
// apps/client/server/utils/adminAuditActor.typecheck.ts fails client typecheck when the user stops fitting it.
export type ActorIdentity = { id: string; username: string; name: string; email?: string | null; isAdmin: boolean };
type RequestAuditActor = AuditActor & { userId: string };

// Typed routes pass Request<unknown, ...>; this accepts those as well as the express default. The
// extra fields are a structural slice of the Express augmentation in apps/client/global.d.ts,
// which a program outside apps/client does not load.
export type AuditRequest = Request<unknown, unknown, unknown, unknown, Record<string, unknown>> & {
  user?: ActorIdentity;
  apiKeyInfo?: { keyId: string };
  logger?: { error: (message: string, meta?: Record<string, unknown>) => void };
  requestId?: string;
};

export type RecordAdminActionFromRequestInput = Omit<adminAuditService.RecordAdminActionInput, 'actor' | 'context'> & {
  actorScope?: AuditActor['scope'];
};

export const toUserActor = (user: ActorIdentity, scope: AuditActor['scope']): RequestAuditActor => ({
  kind: 'user',
  scope,
  userId: user.id,
  email: user.email ?? undefined,
  name: user.name || user.username,
  wasAdmin: user.isAdmin,
});

const lookUpImpersonator = async (req: AuditRequest, impersonatedBy: string) => {
  try {
    return await userRepository.findById(impersonatedBy);
  } catch (error) {
    // Attribution must not abort the admin operation; the fallback actor still names who acted.
    const meta = { impersonatedBy, error };
    if (req.logger) req.logger.error('[ADMIN_AUDIT_ACTOR_LOOKUP_FAILED]', meta);
    else Logger.error('[ADMIN_AUDIT_ACTOR_LOOKUP_FAILED]', meta);
    return null;
  }
};

const resolveActor = async (req: AuditRequest, scope: AuditActor['scope']): Promise<RequestAuditActor> => {
  const { user, apiKeyInfo } = req;
  if (!user) throw new Error('recordAdminActionFromRequest requires an authenticated request');

  // Declared locally: the `impersonatedBy` augmentation lives in apps/client/global.d.ts, which a
  // program importing this file from outside apps/client does not load.
  const { impersonatedBy } = user as typeof user & { impersonatedBy?: string };
  // The acting identity is the real admin; req.user is the account being impersonated.
  const admin = impersonatedBy ? await lookUpImpersonator(req, impersonatedBy) : undefined;
  const base: RequestAuditActor = !impersonatedBy
    ? toUserActor(user, scope)
    : {
        ...(admin
          ? toUserActor(admin, scope)
          : { kind: 'user', scope, userId: impersonatedBy, name: 'Unknown admin', wasAdmin: true }),
        impersonatedUserId: user.id,
      };

  return apiKeyInfo ? { ...base, kind: 'apiKey', apiKeyId: apiKeyInfo.keyId } : base;
};

const buildContext = (req: AuditRequest): StoredAuditContext => ({
  ip: getClientIp(req),
  userAgent: req.headers['user-agent'],
  requestId: req.requestId,
  route: req.url.split('?')[0],
  source: req.apiKeyInfo ? 'api_key' : 'admin_ui',
});

/** Reads the grant thresholds from AdminSettings; recordAdminAction escalates a grant above either. */
export const loadCreditGrantPolicy = async (): Promise<adminAuditService.CreditGrantPolicy> => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['AdminAuditCriticalGrantCredits', 'AdminAuditDailyGrantCredits'] }
  );
  return {
    singleGrantCredits: getSettingsValue(
      'AdminAuditCriticalGrantCredits',
      settings,
      ADMIN_AUDIT_DEFAULT_CRITICAL_GRANT_CREDITS
    ),
    dailyTotalCredits: getSettingsValue(
      'AdminAuditDailyGrantCredits',
      settings,
      ADMIN_AUDIT_DEFAULT_DAILY_GRANT_CREDITS
    ),
    sumCreditsGranted: (actorUserId, since) => adminAuditLogRepository.sumCreditsGranted(actorUserId, since),
  };
};

const writerAdapters = async (
  req: AuditRequest,
  action: AdminAuditAction,
  preloadedPolicy?: () => Promise<adminAuditService.CreditGrantPolicy>
): Promise<adminAuditService.RecordAdminActionAdapters> => ({
  db: { adminAuditLog: adminAuditLogRepository },
  creditGrantPolicy: ADMIN_AUDIT_CREDIT_GRANT_ACTIONS.includes(action)
    ? await (preloadedPolicy ?? loadCreditGrantPolicy)()
    : undefined,
  logger: req.logger,
});

/**
 * The `{ actor, context }` pair recordAdminActionFromRequest stamps on an entry, for services that
 * write the audit entry themselves (they take the pair as input).
 */
export const resolveAdminAuditFromRequest = async (
  req: AuditRequest,
  actorScope: AuditActor['scope'] = 'platform'
): Promise<{ actor: AuditActor; context: StoredAuditContext }> => ({
  actor: await resolveActor(req, actorScope),
  context: buildContext(req),
});

/**
 * `options.creditGrantPolicy` lets a caller writing many entries (a bulk batch) read the AdminSettings
 * thresholds once instead of once per entry. `options.strictOrganizationEvent` rethrows a failed organization
 * audit event; set it inside a transaction, where a swallowed failure aborts the transaction invisibly.
 */
export const recordAdminActionFromRequest = async (
  req: AuditRequest,
  { actorScope, ...input }: RecordAdminActionFromRequestInput,
  options: {
    creditGrantPolicy?: () => Promise<adminAuditService.CreditGrantPolicy>;
    strictOrganizationEvent?: boolean;
  } = {}
): Promise<AuditEntry | null> => {
  const actor = await resolveActor(req, actorScope ?? 'platform');
  const entry = await adminAuditService.recordAdminAction(
    { ...input, actor, context: buildContext(req) },
    await writerAdapters(req, input.action, options.creditGrantPolicy)
  );
  const action = organizationLifecycleAuditActions[input.action];
  if (action && actorScope === 'organization' && input.target.kind === 'organization' && req.user) {
    try {
      await recordOrganizationAuditEvent({
        organizationId: input.target.id,
        actorUserId: actor.userId,
        action,
      });
    } catch (error) {
      if (options.strictOrganizationEvent || input.action === 'org.owner.transferred') throw error;
      Logger.error('[ORGANIZATION_AUDIT_WRITE_FAILED]', { action, error });
    }
  }
  return entry;
};

/**
 * Writes one admin audit entry for a caller that has already decided who the actor is. Lets shared
 * admin operations (the bulk user actions, blockedEmailDomains) run from a request or from a job.
 */
export type AdminAuditWriter = (
  input: RecordAdminActionFromRequestInput,
  options?: { creditGrantPolicy?: () => Promise<adminAuditService.CreditGrantPolicy> }
) => Promise<AuditEntry | null>;

/** The writer for a request: the request's admin is the actor. */
export const requestAuditWriter =
  (req: AuditRequest): AdminAuditWriter =>
  (input, options) =>
    recordAdminActionFromRequest(req, input, options);

/** For routes with no req.user (returnToAdmin authenticates by cookie): the caller names the actor. */
export const recordAdminActionForActor = async (
  req: AuditRequest,
  actor: AuditActor,
  input: Omit<adminAuditService.RecordAdminActionInput, 'actor' | 'context'>
): Promise<AuditEntry | null> =>
  adminAuditService.recordAdminAction(
    { ...input, actor, context: buildContext(req) },
    await writerAdapters(req, input.action)
  );

/**
 * Shown when the request carries no `reason` key at all. A bundle new enough to send the key also
 * renders the field, so an absent key means the tab predates the reason prompt - point at the reload
 * instead of a validation error about a field the reader cannot see.
 */
export const ADMIN_ACTION_REASON_MISSING_MESSAGE =
  'This page is running an outdated version of the app. Reload the page and try again.';

/** Validates a reason-required admin action's reason; a missing or short reason is a 400. */
export const parseAdminActionReason = (value: unknown): string => {
  if (value === undefined) throw new BadRequestError(ADMIN_ACTION_REASON_MISSING_MESSAGE);
  const parsed = AdminActionReasonSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'A reason is required');
  return parsed.data;
};

/** Non-throwing read of an optional reason, for audit writes made after the change has committed. */
export const readAdminActionReason = (value: unknown): string | undefined => {
  const parsed = AdminActionReasonSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

export const definedKeys = (data: Record<string, unknown>): string[] =>
  Object.keys(data).filter(key => data[key] !== undefined);

// Ids compare case-insensitively: Mongo resolves an upper-case hex id to the same user.
export const isSameUserId = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

// Under impersonation req.user is the impersonated account, so the real admin must be checked too.
export const isSelfOrImpersonator = (user: { id: string }, targetId: string): boolean => {
  const { impersonatedBy } = user as typeof user & { impersonatedBy?: string };
  return isSameUserId(user.id, targetId) || (!!impersonatedBy && isSameUserId(impersonatedBy, targetId));
};

export const SELF_ADMIN_ACTION_MESSAGE = 'Admins cannot perform this action on their own account.';

type DeniedAction = Extract<AdminAuditAction, `${string}.denied`>;

/**
 * No self-service privilege: records the attempt as a critical `*.denied` entry, then throws a 403.
 * The denied entry is best-effort, so a failed write never turns the 403 into a 500.
 */
export const denySelfAdminAction = async (
  req: AuditRequest,
  {
    action,
    attempted,
    target,
    message = SELF_ADMIN_ACTION_MESSAGE,
  }: { action: DeniedAction; attempted: AdminAuditAction; target: AuditTarget; message?: string }
): Promise<never> => {
  await recordAdminActionFromRequest(req, {
    action,
    target,
    summary: `blocked ${attempted} on their own account`,
    details: { attemptedAction: attempted },
  });
  throw new ForbiddenError(message);
};

export const systemAuditActor = (name: string): AuditActor => ({
  kind: 'system',
  scope: 'platform',
  name,
  wasAdmin: false,
});

/** Audit target for the account an admin action is taken against. */
export const userAuditTarget = async (userId: string) => {
  const user = await userRepository.findById(userId);
  return { kind: 'user' as const, id: userId, displayName: user?.email ?? user?.username ?? userId };
};

/**
 * Audits an admin grant the credit balance cap refused, as other refused grants are: a best-effort
 * `user.credits.denied` entry. Call it outside the grant's transaction, which the refusal rolled back.
 * Ignores any other error, so a catch block can call it unconditionally and rethrow. The target is the
 * capped holder unless `targetUserId` names the account the action is recorded against.
 */
export const auditBalanceCapRefusal = async (
  req: AuditRequest,
  error: unknown,
  attempted: AdminAuditAction,
  { targetUserId }: { targetUserId?: string } = {}
): Promise<void> => {
  if (!isCreditBalanceCapExceededError(error)) return;
  const holderId = error.ownerId;
  try {
    let target: AuditTarget;
    if (targetUserId !== undefined) target = await userAuditTarget(targetUserId);
    else if (holderId === null) throw new Error('A refusal for a holder not yet created needs targetUserId');
    else if (error.ownerType === CreditHolderType.Organization) {
      const organization = await organizationRepository.findById(holderId);
      target = { kind: 'organization', id: holderId, displayName: organization?.name ?? holderId };
    } else target = await userAuditTarget(holderId);
    await recordAdminActionFromRequest(req, {
      action: 'user.credits.denied',
      target,
      summary: `blocked ${attempted}: ${error.requestedCredits} credits would pass the balance cap`,
      details: {
        attemptedAction: attempted,
        requestedCredits: error.requestedCredits,
        balance: error.balance,
        ...(error.heldCredits > 0 ? { heldCredits: error.heldCredits } : {}),
        cap: error.cap,
      },
    });
  } catch (auditError) {
    // The refusal still reaches the admin; a lost denied entry must not turn it into a 500.
    Logger.error('[BALANCE_CAP_REFUSAL_AUDIT_FAILED]', { ownerId: holderId, error: auditError });
  }
};
