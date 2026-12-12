# Sharing the MCP challenge response headers policy

`infra/mcpAuthChallenge.ts` adds CloudFront behaviors for `/mcp`, `/api/mcp` and
`/api/mcp/*` with a response headers policy that delivers the endpoint's
`WWW-Authenticate: Bearer` challenge to viewers.

CloudFront allows 20 custom response headers policies per account by default, and
each stage that owns its router creates one. In an account that runs many stages
(previews), create one shared policy and set `MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ID`
to its id in the deployer's environment. Stages then attach that policy and create
none of their own; the next deploy of an existing stage deletes its own copy. The
configuration must match `MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ARGS`:

```bash
aws cloudfront create-response-headers-policy --response-headers-policy-config '{
  "Name": "bike4mind-mcp-challenge",
  "Comment": "Deliver the MCP endpoint Bearer challenge to viewers",
  "CustomHeadersConfig": { "Quantity": 1, "Items": [
    { "Header": "WWW-Authenticate", "Value": "Bearer", "Override": false }
  ] },
  "RemoveHeadersConfig": { "Quantity": 1, "Items": [
    { "Header": "x-amzn-remapped-www-authenticate" }
  ] }
}' --query ResponseHeadersPolicy.Id --output text
```
