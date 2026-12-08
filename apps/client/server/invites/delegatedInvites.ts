import {
  DELEGATED_INVITE_TTL_DAYS,
  RegInviteSource,
  RegInviteStatusType,
  requireEnv,
  sanitizeLandingPath,
  type DelegatedInviteState,
  type DelegatedSendResult,
  type IGrantPackageDocument,
  type IPackageInviterAssignmentDocument,
  type IRegInviteDocument,
} from '@bike4mind/common';
import { grantPackageRepository, registrationInviteRepository, User } from '@bike4mind/database';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { EmailEvents } from '@bike4mind/server-utils/utils/eventBus';
import { getLogoUrl, buildEmailLogoImg } from '@bike4mind/server-utils/utils/mailer/emailHelpers';
import { escapeHtml } from '@bike4mind/utils/escapeHtml';
import { generateCode } from '@server/managers/regInviteManager';

type Logger = { error: (message: string, meta?: Record<string, unknown>) => void };
type Sender = { id: string; email?: string | null; name?: string | null; username?: string | null };

const DAY_MS = 24 * 60 * 60 * 1000;
const CAP_RECHECK_ATTEMPTS = 3;
const CAP_RECHECK_DELAY_MS = 75;

export const INVITE_EMAIL_SUBJECT = 'You have been invited';

export const isLiveInvite = (invite: Pick<IRegInviteDocument, 'status' | 'used' | 'expiresAt'>, now: Date): boolean =>
  invite.status === RegInviteStatusType.open && !invite.used && (!invite.expiresAt || invite.expiresAt > now);

const senderDisplayName = (sender: Sender): string => sender.name || sender.username || 'A teammate';

export function buildInviteEmailBody(options: {
  code: string;
  senderName: string;
  message?: string;
  landingPath?: string | null;
}): string {
  const landing = sanitizeLandingPath(options.landingPath);
  const params = new URLSearchParams({ code: options.code });
  if (landing) params.set('redirectTo', landing);
  const link = `${requireEnv('APP_URL', process.env.APP_URL)}/register?${params.toString()}`;
  const brand = process.env.APP_NAME || '';
  return `<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; line-height: 1.5; color: #333333;">
  <div style="margin: 20px;">
    ${buildEmailLogoImg(brand, getLogoUrl())}
    <p>${escapeHtml(options.senderName)} has invited you to join${brand ? ` ${escapeHtml(brand)}` : ''}.</p>
    ${options.message ? `<p>${escapeHtml(options.message)}</p>` : ''}
    <p>Invite code: <strong>${escapeHtml(options.code)}</strong></p>
    <p><a href="${escapeHtml(link)}">Click here to register</a></p>
  </div>
</body>
</html>`;
}

async function deliver(
  to: string,
  invite: Pick<IRegInviteDocument, 'code' | 'landingPath'>,
  options: { sender: Sender; message?: string; fallbackLanding?: string | null; logger?: Logger }
): Promise<void> {
  const body = buildInviteEmailBody({
    code: invite.code,
    senderName: senderDisplayName(options.sender),
    message: options.message,
    landingPath: invite.landingPath ?? options.fallbackLanding,
  });
  try {
    await EmailEvents.Send.publish({ to, subject: INVITE_EMAIL_SUBJECT, body });
  } catch (error) {
    // The invite stays and can be resent; a delivery failure must not read as a cap or budget refusal.
    options.logger?.error('Failed to deliver delegated invite email', { error });
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Decides whether a freshly inserted delegated invite keeps its slot. Inserting first and counting
 * after means two concurrent sends each see the other: a sender may keep the slot only when the
 * pending total, itself included, is within the cap, so the sent set can never exceed it. An invite
 * ranked past the cap by `_id` is closed at once. One ranked within the cap while the total is still
 * over waits briefly for the later inserts to close themselves, then closes if the total stays over.
 */
export async function claimDelegatedSlot(
  invite: { id: string },
  inviterId: string,
  grantPackageId: string,
  pendingCap: number,
  now: Date = new Date()
): Promise<boolean> {
  for (let attempt = 0; attempt < CAP_RECHECK_ATTEMPTS; attempt++) {
    const total = await registrationInviteRepository.countPendingDelegated(inviterId, grantPackageId, now);
    if (total <= pendingCap) return true;
    const rank = await registrationInviteRepository.countPendingDelegated(inviterId, grantPackageId, now, invite.id);
    if (rank > pendingCap) break;
    await sleep(CAP_RECHECK_DELAY_MS);
  }
  await registrationInviteRepository.closeIfOpen(invite.id, new Date());
  return false;
}

export type SendDelegatedInput = {
  inviter: Sender;
  sentByAdminId?: string;
  pkg: IGrantPackageDocument;
  /** The inviter's live assignment; its `pendingCap` is enforced. Null skips the cap (admin sends). */
  assignment: IPackageInviterAssignmentDocument | null;
  emails: string[];
  message?: string;
  landingPath?: string | null;
  logger?: Logger;
  now?: Date;
};

/** Per-address outcomes for a delegated send. Callers have already run their gates and charged their budgets. */
export async function sendDelegatedInvites(input: SendDelegatedInput): Promise<DelegatedSendResult[]> {
  const { inviter, sentByAdminId, pkg, assignment, emails, message, landingPath, logger } = input;
  const now = input.now ?? new Date();

  const headroom = await grantPackageRepository.getHeadroom(pkg.id, now);
  if (!headroom.open) return emails.map(email => ({ email, outcome: 'package_full' }));

  const accounts = new Set(
    (
      await User.find({ email: { $in: emails } })
        .collation({ locale: 'en', strength: 2 })
        .select('email')
        .lean<Array<{ email: string }>>()
    ).map(u => u.email.toLowerCase())
  );
  const existing = (await registrationInviteRepository.find({ email: { $in: emails } })) as IRegInviteDocument[];
  const liveByEmail = new Map<string, IRegInviteDocument[]>();
  for (const invite of existing) {
    if (!invite.email || !isLiveInvite(invite, now)) continue;
    liveByEmail.set(invite.email, [...(liveByEmail.get(invite.email) ?? []), invite]);
  }

  const results: DelegatedSendResult[] = [];
  for (const email of emails) {
    if (accounts.has(email)) {
      results.push({ email, outcome: 'has_account' });
      continue;
    }
    const live = liveByEmail.get(email) ?? [];
    const ownSamePackage = live.find(
      invite =>
        invite.userId === inviter.id && invite.source === RegInviteSource.delegated && invite.grantPackageId === pkg.id
    );
    if (ownSamePackage) {
      await deliver(email, ownSamePackage, { sender: inviter, message, fallbackLanding: pkg.landingPath, logger });
      results.push({ email, outcome: 'resent', code: ownSamePackage.code });
      continue;
    }
    if (live.length > 0) {
      results.push({ email, outcome: 'pending_elsewhere' });
      continue;
    }

    const created = await registrationInviteRepository.create({
      userId: inviter.id,
      email,
      code: generateCode(),
      status: RegInviteStatusType.open,
      source: RegInviteSource.delegated,
      grantPackageId: pkg.id,
      expiresAt: new Date(now.getTime() + DELEGATED_INVITE_TTL_DAYS * DAY_MS),
      ...(sentByAdminId ? { sentByAdminId } : {}),
      ...(sanitizeLandingPath(landingPath) ? { landingPath } : {}),
    });
    if (assignment && !(await claimDelegatedSlot(created, inviter.id, pkg.id, assignment.pendingCap, now))) {
      results.push({ email, outcome: 'cap_reached' });
      continue;
    }
    await deliver(email, created, { sender: inviter, message, fallbackLanding: pkg.landingPath, logger });
    results.push({ email, outcome: 'sent', code: created.code });
  }
  return results;
}

export const countOutcomes = (results: readonly DelegatedSendResult[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const { outcome } of results) counts[outcome] = (counts[outcome] ?? 0) + 1;
  return counts;
};

/** Read from status and `used` first, so an admin reopen of a closed invite shows as open again. */
export function deriveInviteState(
  invite: Pick<IRegInviteDocument, 'status' | 'used' | 'usedbyId' | 'cancelledAt' | 'expiresAt' | 'email'>,
  joinedEmails: ReadonlySet<string>,
  now: Date = new Date()
): DelegatedInviteState {
  const open = invite.status === RegInviteStatusType.open && !invite.used;
  if (open && (!invite.expiresAt || invite.expiresAt > now)) {
    return invite.email && joinedEmails.has(invite.email) ? 'joined' : 'open';
  }
  if (invite.usedbyId) return 'redeemed';
  if (invite.cancelledAt) return 'cancelled';
  if (invite.status === RegInviteStatusType.used) return 'closed';
  return 'expired';
}

export async function resendDelegatedInvite(options: {
  invite: IRegInviteDocument;
  sender: Sender;
  fallbackLanding?: string | null;
  logger?: Logger;
}): Promise<void> {
  if (!options.invite.email) throw new BadRequestError('This invite has no address to send to');
  await deliver(options.invite.email, options.invite, {
    sender: options.sender,
    fallbackLanding: options.fallbackLanding,
    logger: options.logger,
  });
}
