import { z } from 'zod';
import type { OrganizationSharingPolicy } from '@bike4mind/common';
import type { ChatImportOrigin } from './claudeImport';

/**
 * Sharing a Desktop chat by link or with named people. Every call names the Desktop session, never
 * the notebook: main reads the notebook id from the stored session (see chatShareIpc.ts), so the
 * renderer cannot point a share at a notebook the chat does not mirror.
 */

/**
 * What the share dialog can do for a chat: share it (a web chat), offer its web original (a copy of a
 * web chat kept on this computer), or explain that it is on this computer only.
 */
export type ChatShareKind = 'web' | 'copy' | 'local';

export function chatShareKind(origin: Pick<ChatImportOrigin, 'kind' | 'forkedAt'> | undefined): ChatShareKind {
  if (origin?.kind !== 'b4m-web') return 'local';
  return origin.forkedAt ? 'copy' : 'web';
}

/**
 * The chat header's Share button: a web chat or a copy of one, on a host whose session calls Desktop
 * serves. A chat on this computer shares from its row menu instead, which explains why it cannot.
 */
export function showsHeaderShare(
  desktopChat: boolean,
  origin: Pick<ChatImportOrigin, 'kind' | 'forkedAt'> | undefined
): boolean {
  return desktopChat && chatShareKind(origin) !== 'local';
}

/** A failed call. `network` is true when the server was never reached, which has its own copy. */
export type ChatShareFailure = { ok: false; error: string; network: boolean };

export type ChatShareInfo =
  | {
      ok: true;
      /** Only the notebook's owner can turn its links off (the server's rule, as on web). */
      isOwner: boolean;
      /** The organization's sharing policy, as a hint: null when there is none or it did not load. */
      policy: OrganizationSharingPolicy | null;
    }
  | ChatShareFailure;

export type ChatShareLinkResult = { ok: true; link: string } | ChatShareFailure;

/** `invited` is the server's resolved recipient count, so a name and its email count once. */
export type ChatShareInviteResult = { ok: true; invited: number } | ChatShareFailure;

/** `none` is the server's 404 for a chat that has no links to turn off. */
export type ChatShareTurnOffResult = { ok: true; outcome: 'off' | 'none' } | ChatShareFailure;

export const chatShareInviteRequestSchema = z.object({
  sessionId: z.string().min(1),
  recipients: z.array(z.string().trim().min(1)).min(1),
});
export type ChatShareInviteRequest = z.infer<typeof chatShareInviteRequestSchema>;

/**
 * The invite field takes emails or usernames separated by commas (semicolons and line breaks count
 * too). Not spaces: the server resolves each entry exactly, and a username may contain one.
 */
export function parseShareRecipients(input: string): string[] {
  return [...new Set(input.split(/[,;\n]+/).map(entry => entry.trim()))].filter(Boolean);
}
