import { describe, expect, it } from 'vitest';
import { ModelBackend, type ModelInfo } from '@bike4mind/common';
import { isAuditedProviderRoute } from './auditedProviderRoute';

type Route = Pick<ModelInfo, 'backend' | 'adapterFamily'>;

describe('isAuditedProviderRoute', () => {
  it.each<Route>([
    { backend: ModelBackend.OpenAI },
    { backend: ModelBackend.OpenAI, adapterFamily: 'openai-chat' },
    { backend: ModelBackend.OpenAI, adapterFamily: 'openai-responses' },
    { backend: ModelBackend.Anthropic },
    { backend: ModelBackend.Anthropic, adapterFamily: 'anthropic-messages' },
  ])('accepts a direct provider route %o', route => {
    expect(isAuditedProviderRoute(route)).toBe(true);
  });

  it.each<Route | undefined>([
    undefined,
    { backend: ModelBackend.Bedrock },
    { backend: ModelBackend.OpenAI, adapterFamily: 'anthropic-messages' },
    { backend: ModelBackend.Anthropic, adapterFamily: 'openai-chat' },
  ])('rejects %o', route => {
    expect(isAuditedProviderRoute(route)).toBe(false);
  });
});
