import { z } from 'zod';
import { ApiErrorSchema } from './chat';

/**
 * Wire schemas for the remote host registry and relay tickets (`/api/v1/remote-hosts/*`).
 *
 * REMOTE_HOST_PLATFORMS is the one list: @bike4mind/database's RemoteHostModel stores these values.
 * The ticket roles mirror the relay's TICKET_ROLES (apps/relay/src/ticket.ts): a role the relay
 * does not know is a ticket it refuses.
 */

export const REMOTE_HOST_PLATFORMS = ['macos', 'windows', 'linux'] as const;
export type RemoteHostPlatform = (typeof REMOTE_HOST_PLATFORMS)[number];

export const RELAY_TICKET_ROLES = ['host', 'client', 'pair'] as const;
export type RelayTicketRole = (typeof RELAY_TICKET_ROLES)[number];

/**
 * Hosts and devices name themselves with a random UUID. Either case is accepted (Swift prints
 * uppercase); the server stores and signs the lowercase form, as the relay expects. Both cases are
 * spelled out because an `i` flag would leak into the OpenAPI pattern string.
 */
export const REMOTE_ID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const RemoteIdSchema = z.string().regex(REMOTE_ID_PATTERN, 'Must be a UUID');

/** An X25519 public key: 32 bytes, unpadded base64url. */
export const RemoteHostPublicKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/, 'Must be a 32-byte key in unpadded base64url');

export const REMOTE_HOST_NAME_MAX_LENGTH = 128;
export const REMOTE_HOST_VERSION_MAX_LENGTH = 64;

export const RemoteHostParamsSchema = z.object({ hostId: RemoteIdSchema });
export const RemoteDeviceParamsSchema = z.object({ deviceId: RemoteIdSchema });

export const RemoteHostRegisterRequestSchema = z.strictObject({
  /** The machine's display name, as its owner sees it in the machine list. */
  name: z
    .string()
    .trim()
    .min(1)
    .max(REMOTE_HOST_NAME_MAX_LENGTH)
    // The Cc set as explicit ranges: a `u` flag would leak into the OpenAPI pattern string.
    // eslint-disable-next-line no-control-regex -- rejecting these characters is the point of the check.
    .regex(/^[^\x00-\x1f\x7f-\x9f]*$/, 'Must not contain control characters'),
  platform: z.enum(REMOTE_HOST_PLATFORMS),
  hostVersion: z.string().trim().min(1).max(REMOTE_HOST_VERSION_MAX_LENGTH),
  /** Whether phone access is on for this machine; relay tickets for it are refused while false. */
  relayEnabled: z.boolean(),
  /** The host's static key, once it has one. Informational: no client trusts a key from the server. */
  publicKey: RemoteHostPublicKeySchema.optional(),
});
export type RemoteHostRegisterRequest = z.infer<typeof RemoteHostRegisterRequestSchema>;

export const RemoteHostSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  platform: z.enum(REMOTE_HOST_PLATFORMS),
  hostVersion: z.string(),
  relayEnabled: z.boolean(),
  lastSeenAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export type RemoteHostSummary = z.infer<typeof RemoteHostSchema>;

export const RemoteHostListResponseSchema = z.object({ hosts: z.array(RemoteHostSchema) });
export type RemoteHostListResponse = z.infer<typeof RemoteHostListResponseSchema>;

/**
 * One shape per role, each strict, so a field that does not belong to the role is refused rather
 * than signed into a ticket:
 * - `host`: the machine itself dials the relay for `hostId`.
 * - `client`: a paired device (`deviceId`) reaches `hostId`.
 * - `pair`: a pairing rendezvous; `deviceId` when the caller already has one.
 */
export const RelayTicketRequestSchema = z.discriminatedUnion('role', [
  z.strictObject({ role: z.literal('host'), hostId: RemoteIdSchema }),
  z.strictObject({ role: z.literal('client'), hostId: RemoteIdSchema, deviceId: RemoteIdSchema }),
  z.strictObject({ role: z.literal('pair'), deviceId: RemoteIdSchema.optional() }),
]);
export type RelayTicketRequest = z.infer<typeof RelayTicketRequestSchema>;

export const RelayTicketResponseSchema = z.object({
  /** Compact JWS (ES256), single use, presented to the relay as the `ticket.<jws>` subprotocol. */
  ticket: z.string(),
  expiresAt: z.iso.datetime(),
});
export type RelayTicketResponse = z.infer<typeof RelayTicketResponseSchema>;

export const RevokedRemoteDeviceSchema = z.object({
  deviceId: z.string(),
  revokedAt: z.iso.datetime(),
});
export const RevokedRemoteDeviceListResponseSchema = z.object({ devices: z.array(RevokedRemoteDeviceSchema) });
export type RevokedRemoteDeviceListResponse = z.infer<typeof RevokedRemoteDeviceListResponseSchema>;

/**
 * Machine-readable refusal reasons, so a client can show the right state without parsing prose.
 */
export const REMOTE_ACCESS_ERROR_CODES = [
  /** The server switch is off: no tickets are issued. */
  'remote_access_disabled',
  /** The signed-in app is not one that may make this call. */
  'client_not_allowed',
  /** The caller has no machine with this id. */
  'host_not_found',
  /** Phone access is off on that machine. */
  'host_relay_disabled',
  /** This device was removed from the account. */
  'device_revoked',
  /** The account already has the most machines it may register. */
  'host_limit_reached',
] as const;
export type RemoteAccessErrorCode = (typeof REMOTE_ACCESS_ERROR_CODES)[number];

export const RemoteAccessErrorSchema = ApiErrorSchema.extend({
  errorCode: z.enum(REMOTE_ACCESS_ERROR_CODES).optional(),
});
