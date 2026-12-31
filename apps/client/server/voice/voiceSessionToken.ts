import jwt from 'jsonwebtoken';
import { z } from 'zod';
import {
  AuthOriginSchema,
  CLIENT_SURFACES,
  CreditHolderType,
  PublicLakeScopeSchema,
  type AuthOrigin,
} from '@bike4mind/common';
import { Config } from '@bike4mind/server-utils/utils/config';

// Voice v2 session token - a short-lived signed JWT that binds an ElevenLabs
// voice call to a specific B4M user/session. It is minted by POST /sessions and
// forwarded by the browser to ElevenLabs as `custom_llm_extra_body.b4m_session`;
// ElevenLabs echoes it on every Custom-LLM request to the proxy, which verifies
// it. The proxy trusts ONLY the claims inside the verified token - never raw
// request-body fields - so a caller who reaches the proxy URL cannot impersonate
// another user by supplying their userId.
//
// Audience scopes the token to this one endpoint so a leaked token can't be
// replayed against other JWT-accepting routes (login, websocket, CLI auth).
const VOICE_TOKEN_AUDIENCE = 'voice-v2-llm-proxy';

export const VoiceSessionContextSchema = z
  .object({
    userId: z.string().min(1),
    // The user's home organization, '' for none.
    organizationId: z.string(),
    // The account selected when the call started: an organization id, or null for personal credits. Absent when
    // the start named none, and the turns then run on `organizationId`.
    billingOrganizationId: z.string().min(1).nullable().optional(),
    sessionId: z.string().min(1),
    reasoningModelId: z.string().min(1),
    // How the minting request was authenticated; the proxy forwards it to the turn's tools
    // (ToolContext.authOrigin). Optional on the wire only for a token minted before the claim existed
    // (see the transform); signVoiceSessionToken takes the transform's output type, which requires it.
    authOrigin: AuthOriginSchema.optional(),
    // The `b4m_live_` key that minted the token, when one did, forwarded as ToolContext.apiKeyId.
    apiKeyId: z.string().min(1).optional(),
    // Who that key bills, from the minting request's verified key info. No longer read by the spend freeze
    // check, which keeps the acting user for every key.
    apiKeyBillingOwnerType: z.enum([CreditHolderType.User, CreditHolderType.Organization]).optional(),
    // That key lacks the admin scope, so the proxy withholds the owner's admin role on its reload.
    adminRoleWithheld: z.boolean().optional(),
    // Public-lake retrieval scope the minting request resolved; absent for a browser session.
    publicLakeScope: PublicLakeScopeSchema.optional(),
    // Trusted file-input admission from the minting door; absent key claims fail closed downstream.
    fileInputsAllowed: z.boolean().optional(),
    // ISO start of the credit hold this call bills against, so its activity marks only that hold.
    // Optional: tokens minted before the claim existed still verify until they expire.
    // Follow-up: make it required once one token TTL has passed after deploy, deleting the proxy's claimless branch.
    voiceHoldStartedAt: z.string().datetime().optional(),
    // Where the call was started, for usage analytics only. An absent or unrecognized value reads as unknown and
    // never rejects the token.
    client: z.enum(CLIENT_SURFACES).optional().catch(undefined),
    impersonated: z.boolean().optional().catch(undefined),
  })
  // A pre-claim token carried the key id alone: keep it a key turn, and fail anything else closed.
  .transform((ctx): typeof ctx & { authOrigin: AuthOrigin } => ({
    ...ctx,
    authOrigin: ctx.authOrigin ?? (ctx.apiKeyId ? 'apiKey' : 'internal'),
  }));

export type VoiceSessionContext = z.infer<typeof VoiceSessionContextSchema>;

/** Sign a session-bound token valid for `ttlSeconds`. */
export function signVoiceSessionToken(ctx: VoiceSessionContext, ttlSeconds: number): string {
  // Spread only the known claims so we never accidentally embed extra fields.
  const payload: VoiceSessionContext = VoiceSessionContextSchema.parse(ctx);
  return jwt.sign(payload, Config.JWT_SECRET, {
    audience: VOICE_TOKEN_AUDIENCE,
    expiresIn: ttlSeconds,
  });
}

/**
 * Verify and decode a session token. Throws (JsonWebTokenError / TokenExpiredError
 * / ZodError) if the signature, audience, expiry, or claim shape is invalid.
 */
export function verifyVoiceSessionToken(token: string): VoiceSessionContext {
  const decoded = jwt.verify(token, Config.JWT_SECRET, { audience: VOICE_TOKEN_AUDIENCE });
  return VoiceSessionContextSchema.parse(decoded);
}
