import { MCP_CONNECTOR_REQUESTABLE_SCOPES } from '@bike4mind/common';
import { getOidcDiscovery } from '@server/auth/oauthServer';
import { mcpResourceUrl, oauthIssuer } from './resource';

/** RFC 9728 protected-resource metadata for the MCP endpoint. */
export function getMcpProtectedResourceMetadata() {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [oauthIssuer()],
    scopes_supported: [...MCP_CONNECTOR_REQUESTABLE_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Bike4Mind MCP',
  };
}

/**
 * RFC 8414 authorization-server metadata: the OIDC discovery document plus what a connector needs. A connector is
 * identified by a Client ID Metadata Document, or registers itself at `registration_endpoint` (RFC 7591,
 * pages/api/oauth/register.ts).
 */
export function getAuthorizationServerMetadata() {
  const discovery = getOidcDiscovery();
  return {
    ...discovery,
    scopes_supported: [...new Set([...discovery.scopes_supported, ...MCP_CONNECTOR_REQUESTABLE_SCOPES])],
    registration_endpoint: `${discovery.issuer}/api/oauth/register`,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}
