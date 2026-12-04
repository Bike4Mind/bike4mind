import { canAccessAdmin, hasAdminPermission, isFullAdmin, type AdminIdentity } from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { Logger } from '@bike4mind/observability';

interface DlqMessageLike {
  MessageId?: string;
  Body?: string;
}

function recipientsOf(body: string | undefined): string[] {
  if (!body) return [];
  try {
    const to: unknown = (JSON.parse(body) as { detail?: { to?: unknown } } | null)?.detail?.to;
    if (typeof to !== 'string') return [];
    // `Name <addr>` resolves to addr; a recipient that is not a bare address leaves the body withheld.
    const addresses = to
      .split(',')
      .map(part => (/<([^<>]*)>\s*$/.exec(part)?.[1] ?? part).trim().toLowerCase())
      .filter(Boolean);
    return addresses.every(address => /^[^\s<>@",]+@[^\s<>@",]+$/.test(address)) ? addresses : [];
  } catch {
    return [];
  }
}

/**
 * Ids of the restrictedBody DLQ messages `actor` may read. A full admin reads them all. A
 * logs:read_restricted delegate reads one only when all its named recipients (`detail.to`) resolve to accounts and none
 * is an account with admin access or one in its deletion grace period, the same owner rule
 * assertSupportReadableOwner (adminSupportAccess.ts) applies to model logs. A delegate calling with an API
 * key reads none, as model log content and incident images are session-only. A failed recipient lookup
 * withholds every body rather than failing the listing.
 */
export async function readableRestrictedDlqBodies(
  actor: AdminIdentity | null | undefined,
  messages: readonly DlqMessageLike[],
  { viaApiKey }: { viaApiKey: boolean }
): Promise<Set<string>> {
  const ids = (message: DlqMessageLike) => (message.MessageId ? [message.MessageId] : []);
  if (isFullAdmin(actor)) return new Set(messages.flatMap(ids));
  if (viaApiKey || !hasAdminPermission(actor, 'logs:read_restricted')) return new Set();

  const recipients = messages.map(message => recipientsOf(message.Body));
  const emails = [...new Set(recipients.flat())];
  if (emails.length === 0) return new Set();
  let users: Awaited<ReturnType<typeof userRepository.findAllByEmailsOrUsernames>>;
  try {
    users = await userRepository.findAllByEmailsOrUsernames(emails, []);
  } catch (error) {
    Logger.warn('[DLQ] Could not resolve restricted body recipients; withholding the bodies', {
      errorName: error instanceof Error ? error.name : 'Unknown',
    });
    return new Set();
  }
  const resolved = new Set(users.map(user => (user.email ?? '').toLowerCase()));
  const refused = new Set(
    users.filter(user => user.deletion || canAccessAdmin(user)).map(user => (user.email ?? '').toLowerCase())
  );
  return new Set(
    messages.flatMap((message, index) =>
      recipients[index].length > 0 && recipients[index].every(email => resolved.has(email) && !refused.has(email))
        ? ids(message)
        : []
    )
  );
}
