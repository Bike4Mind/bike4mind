/**
 * Pins the Anthropic API version on every `@anthropic-ai/sdk` client we build.
 *
 * SDK 1.x defaults to `2026-10-21`, which rejects `temperature`, `top_p` and `top_k`. We still
 * send those to pre-4.7 Claude models (user-configurable sampling), so the pin stays until
 * sampling settings stop being sent to Claude; then drop it and move to `2026-10-21`.
 * Bedrock is unaffected: it sends its own `anthropic_version` body field.
 */
export const ANTHROPIC_API_VERSION_HEADERS = { 'anthropic-version': '2023-06-01' } as const;

/** Sampling fields SDK 1.x dropped from its request types; accepted on the pinned version. */
export type AnthropicSamplingParams = {
  temperature?: number;
  top_p?: number;
  top_k?: number;
};
