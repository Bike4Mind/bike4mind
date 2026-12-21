// The hosted MCP endpoint (apps/client/pages/api/mcp/*, and the bare /mcp that next.config.mjs rewrites to
// /api/mcp). Its 401s carry `WWW-Authenticate: Bearer` at the origin, but the Lambda function URL in front of
// the server delivers that header as `x-amzn-remapped-www-authenticate`, and CloudFront runs no viewer-response
// function on a 4xx. So these behaviors attach a response headers policy that restores the challenge.
// A shared policy built from these args must stay in step: infra/mcp-challenge-response-headers-policy.md.
export const MCP_CHALLENGE_PATHS = ['/mcp', '/api/mcp', '/api/mcp/*'] as const;

// Must match the challenge apps/client/pages/api/mcp/index.ts sets on its 401s.
export const MCP_AUTH_CHALLENGE = 'Bearer';

export const MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ARGS = {
  comment: 'Deliver the MCP endpoint Bearer challenge to viewers',
  customHeadersConfig: {
    // override false keeps any WWW-Authenticate the origin manages to deliver itself.
    items: [{ header: 'WWW-Authenticate', value: MCP_AUTH_CHALLENGE, override: false }],
  },
  removeHeadersConfig: { items: [{ header: 'x-amzn-remapped-www-authenticate' }] },
};

export function mcpChallengeCacheBehaviors<Behavior extends object, Policy>(
  defaultBehavior: Behavior,
  responseHeadersPolicyId: Policy
) {
  return MCP_CHALLENGE_PATHS.map(pathPattern => ({ ...defaultBehavior, pathPattern, responseHeadersPolicyId }));
}
