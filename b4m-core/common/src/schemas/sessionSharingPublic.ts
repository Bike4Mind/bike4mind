import { z } from 'zod';
import { paginatedResponseSchema } from './pagination';
import { MAX_PROJECT_INVITE_MESSAGE_LENGTH, MAX_PROJECT_INVITE_RECIPIENTS } from './projectSharingPublic';

/**
 * Wire schemas for the public session (notebook) invite sub-resource
 * (api-contract/contracts/sessionSharing.contract.ts).
 *
 * Imported directly (never through the schemas barrel) by the contract and OpenAPI layers, so keep
 * this file free of `@bike4mind/*` imports - the CI spec job loads it without building anything.
 */

/**
 * Ids are plain strings on purpose: a malformed id must answer 404 (CONVENTIONS.md status table),
 * and a path-param schema failure would answer 422.
 */
export const SessionInviteParamSchema = z.object({
  id: z.string().min(1),
  invite_id: z.string().min(1),
});

/** `delete` is left out: a share link is no way to hand someone the power to delete the notebook. */
export const SESSION_INVITE_PERMISSIONS = ['read', 'update', 'share'] as const;

const RecipientListSchema = z
  .array(z.string())
  .describe(
    'Each entry is the address itself when you typed it or it is your own, otherwise the user id of ' +
      'the account it reached (named in `recipient_users`), otherwise a masked address.'
  );

export const SessionInviteSchema = z.object({
  id: z.string(),
  permissions: z.array(z.enum(SESSION_INVITE_PERMISSIONS)).describe('What an invitee gets on the session.'),
  recipients: z.object({
    pending: RecipientListSchema,
    accepted: RecipientListSchema,
    refused: RecipientListSchema,
  }),
  recipient_users: z
    .array(z.object({ user_id: z.string(), name: z.string() }))
    .describe('Display names for the user ids listed in `recipients`.'),
  description: z.string().nullable().describe('The message sent with the invite.'),
  link_only: z
    .boolean()
    .describe(
      'True for a share link that names nobody and anyone holding it can redeem. A closed invite made before this flag was stored, whose named recipients were all still pending, also reads as true.'
    ),
  uses_remaining: z.number().int().describe('How many more times the invite can be accepted.'),
  expires_at: z.string().nullable().describe('ISO 8601 timestamp; invites always expire.'),
  revoked_at: z
    .string()
    .nullable()
    .describe(
      'ISO 8601 timestamp of when the share link was revoked. `null` for a live invite, a named invite, and a link closed before revocation was recorded.'
    ),
  created_at: z.string().nullable().describe('ISO 8601 timestamp.'),
});
export type SessionInvite = z.infer<typeof SessionInviteSchema>;

export const SessionInviteStatusQuerySchema = z.enum(['pending', 'accepted']);

export const ListSessionInvitesResponseSchema = paginatedResponseSchema(SessionInviteSchema);
export type ListSessionInvitesResponse = z.infer<typeof ListSessionInvitesResponseSchema>;

export const CreatedSessionInviteSchema = SessionInviteSchema.extend({
  link: z
    .string()
    .describe(
      'The share link. Anyone holding a link-only invite can accept it while uses remain; named ' +
        'recipients can accept theirs. It is returned only here, never by the list.'
    ),
});
export type CreatedSessionInvite = z.infer<typeof CreatedSessionInviteSchema>;

/**
 * Strict, so a camelCase `expiresAt` is a 422 rather than silently creating an invite that never
 * expires.
 */
export const CreateSessionInviteRequestSchema = z
  .object({
    permissions: z.array(z.enum(SESSION_INVITE_PERMISSIONS)).min(1).describe('What an invitee gets on the session.'),
    recipients: z
      .array(z.string().min(1))
      .max(MAX_PROJECT_INVITE_RECIPIENTS)
      .optional()
      .describe(
        'Email addresses, usernames or user ids to invite; each resolved recipient is emailed the link. ' +
          'Omit it or pass `[]` for a share link that names nobody.'
      ),
    description: z
      .string()
      .max(MAX_PROJECT_INVITE_MESSAGE_LENGTH)
      .optional()
      .describe('A message included in the invite email.'),
    expires_at: z.iso.datetime({ offset: true }).optional().describe('ISO 8601 timestamp in the future.'),
  })
  .strict();
export type CreateSessionInviteRequest = z.infer<typeof CreateSessionInviteRequestSchema>;
