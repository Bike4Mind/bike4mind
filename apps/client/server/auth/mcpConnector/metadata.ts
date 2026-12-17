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
 * RFC 8414 authorization-server metadata: the OIDC discovery document plus what a connector needs. It advertises Client
 * ID Metadata Documents and no `registration_endpoint`, since dynamic registration is not offered.
 */
export function getAuthorizationServerMetadata() {
  const discovery = getOidcDiscovery();
  return {
    ...discovery,
    scopes_supported: [...new Set([...discovery.scopes_supported, ...MCP_CONNECTOR_REQUESTABLE_SCOPES])],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}
