/**
 * RFC 7591 dynamic client registration for MCP connectors (POST /api/oauth/register), for hosts such as Cursor and
 * ChatGPT that register rather than publish a Client ID Metadata Document. A registration becomes an `mcp-connector`
 * OAuthClient row, so the code and token endpoints treat it like any other registered connector.
 *
 * Every redirect URI is classified by classifyDcrRedirectUri (@bike4mind/common): any `invalid` one refuses the
 * registration; the client is stored verified only when all of them are on the allowlist. An unverified client is held
 * to non-spending scopes and private publishing (authorize.ts, middlewares/connectorGrantAuth.ts). A registration no
 * code exchange has used is deleted after MCP_DCR_UNUSED_TTL_SECONDS (tokenEndpoint.ts marks it used).
 */
import {
  MCP_DCR_UNUSED_TTL_SECONDS,
  classifyDcrRedirectUri,
  mcpClientRegistrationRequestSchema,
} from '@bike4mind/common';
import { oauthClientRepository } from '@bike4mind/database/models/auth/OAuthClientModel';

const DEFAULT_CLIENT_NAME = 'MCP client';

export type RegistrationResult = { status: number; body: Record<string, unknown> };
export type ValidRegistration = { name: string; redirectUris: string[]; verified: boolean };

/** Validates a registration request without storing anything, so a refused one costs no shared rate-limit budget. */
export function parseRegistration(
  body: unknown
): { registration: ValidRegistration } | { refusal: RegistrationResult } {
  const parsed = mcpClientRegistrationRequestSchema.safeParse(body);
  if (!parsed.success) {
    return {
      refusal: {
        status: 400,
        body: {
          error: 'invalid_client_metadata',
          error_description: parsed.error.issues[0]?.message ?? 'Invalid request',
        },
      },
    };
  }
  const { redirect_uris, client_name } = parsed.data;

  const classes = redirect_uris.map(classifyDcrRedirectUri);
  if (classes.includes('invalid')) {
    return {
      refusal: {
        status: 400,
        body: {
          error: 'invalid_redirect_uri',
          error_description: 'Redirect URIs must be https, http on a loopback host, or an allowed app scheme',
        },
      },
    };
  }
  return {
    registration: {
      name: client_name ?? DEFAULT_CLIENT_NAME,
      redirectUris: redirect_uris,
      verified: classes.every(c => c === 'verified'),
    },
  };
}

export async function storeRegistration(
  registration: ValidRegistration,
  now = new Date()
): Promise<RegistrationResult> {
  const client = await oauthClientRepository.createDynamicConnector({
    ...registration,
    expiresAt: new Date(now.getTime() + MCP_DCR_UNUSED_TTL_SECONDS * 1000),
  });

  return {
    status: 201,
    body: {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  };
}
