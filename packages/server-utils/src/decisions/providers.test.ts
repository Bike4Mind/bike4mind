import type { Logger } from '@bike4mind/observability';
import { modelDiscoveryService } from '@bike4mind/services';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDecisionProviders,
  resolveCallableDecisionProviders,
  resolveDecisionProviderKey,
  resolvePlatformDecisionProviderKey,
  selectDecisionProviderKey,
} from './providers';

const { getEffectiveLLMApiKeys } = vi.hoisted(() => ({ getEffectiveLLMApiKeys: vi.fn() }));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return { ...actual, apiKeyService: { ...actual.apiKeyService, getEffectiveLLMApiKeys } };
});

type Keys = Parameters<typeof selectDecisionProviderKey>[1];

describe('buildDecisionProviders', () => {
  it('registers the systemOne adapter alongside OpenAI', () => {
    expect(buildDecisionProviders({}).map(provider => provider.id)).toEqual(['openaiDecisions', 'systemOne']);
  });

  it.each(['https://laya.example.com/', 'http://localhost:8080'])('accepts a valid SYSTEMONE_BASE_URL %s', value => {
    expect(() => buildDecisionProviders({ SYSTEMONE_BASE_URL: value })).not.toThrow();
  });

  it.each([
    'laya.example.com',
    'localhost:8080',
    'laya.example.com:8000',
    'ftp://laya.example.com',
    'https://laya.example.com/?a=b',
  ])('disables only the Jev models, with an error log, when SYSTEMONE_BASE_URL is %s', value => {
    const logger = { error: vi.fn() } as unknown as Logger;
    const providers = buildDecisionProviders({ SYSTEMONE_BASE_URL: value }, logger);
    expect(providers.map(provider => provider.id)).toEqual(['openaiDecisions', 'systemOne']);
    const systemOne = providers.find(provider => provider.id === 'systemOne');
    expect(systemOne?.models).toEqual(['subq-snap-1.3', 'subq-snap-latest']);
    expect(systemOne?.disabledModels).toEqual(['jev-1.13.0', 'jev-latest']);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('SYSTEMONE_BASE_URL'));
  });

  it('serves Jev and SubQ Snap from the one systemOne adapter', () => {
    const systemOne = buildDecisionProviders({}).find(provider => provider.id === 'systemOne');
    expect(systemOne?.models).toEqual(['jev-1.13.0', 'jev-latest', 'subq-snap-1.3', 'subq-snap-latest']);
  });
});

describe('selectDecisionProviderKey', () => {
  const keys = { openai: 'sk-openai', typesafe: 'ts-key', subq: 'subq-key' } as unknown as Keys;

  it('maps each vendor to its own key', () => {
    expect(selectDecisionProviderKey('openai', keys)).toBe('sk-openai');
    expect(selectDecisionProviderKey('typesafe', keys)).toBe('ts-key');
    expect(selectDecisionProviderKey('subq', keys)).toBe('subq-key');
    expect(selectDecisionProviderKey('test', keys)).toBe('test-key');
  });
});

describe('resolveCallableDecisionProviders', () => {
  const logger = {} as Logger;
  // Block body: a function returned from beforeEach runs as teardown, and mockReset() returns the mock.
  beforeEach(() => {
    getEffectiveLLMApiKeys.mockReset();
  });

  it('keeps only the providers the caller has a usable key for', async () => {
    getEffectiveLLMApiKeys.mockResolvedValue({ openai: 'sk-openai', typesafe: undefined });
    const callable = await resolveCallableDecisionProviders('user-1', ['openai', 'typesafe'], logger);
    expect([...callable]).toEqual(['openai']);
    expect(getEffectiveLLMApiKeys).toHaveBeenCalledTimes(1);
  });

  it('treats an expired key as missing, as a decision request would', async () => {
    getEffectiveLLMApiKeys.mockResolvedValue({
      openai: modelDiscoveryService.EXPIRED_KEY_SENTINEL,
      typesafe: 'ts-key',
    });
    const callable = await resolveCallableDecisionProviders('user-1', ['openai', 'typesafe'], logger);
    expect([...callable]).toEqual(['typesafe']);
  });

  it('resolves SubQ separately for the caller and for platform-funded decisions', async () => {
    getEffectiveLLMApiKeys
      .mockResolvedValueOnce({ subq: 'subq-user', typesafe: 'typesafe-user' })
      .mockResolvedValueOnce({ subq: 'subq-admin', typesafe: 'typesafe-admin' });

    await expect(resolveDecisionProviderKey('user-1', 'subq', logger)).resolves.toBe('subq-user');
    await expect(resolvePlatformDecisionProviderKey('subq', logger)).resolves.toBe('subq-admin');
    expect(getEffectiveLLMApiKeys).toHaveBeenNthCalledWith(1, 'user-1', expect.anything(), { logger });
    expect(getEffectiveLLMApiKeys).toHaveBeenNthCalledWith(2, null, expect.anything(), { logger });
  });

  it('always keeps the test provider and skips the key lookup when it is the only one', async () => {
    const callable = await resolveCallableDecisionProviders('user-1', ['test'], logger);
    expect([...callable]).toEqual(['test']);
    expect(getEffectiveLLMApiKeys).not.toHaveBeenCalled();
  });

  it('keeps the test provider and filters the rest with a single key lookup', async () => {
    getEffectiveLLMApiKeys.mockResolvedValue({ openai: 'sk-openai', typesafe: undefined });
    const callable = await resolveCallableDecisionProviders('user-1', ['test', 'openai', 'typesafe'], logger);
    expect([...callable].sort()).toEqual(['openai', 'test']);
    expect(getEffectiveLLMApiKeys).toHaveBeenCalledTimes(1);
  });

  it('treats a placeholder key as missing', async () => {
    getEffectiveLLMApiKeys.mockResolvedValue({ openai: 'your-api-key', typesafe: 'ts-key' });
    const callable = await resolveCallableDecisionProviders('user-1', ['openai', 'typesafe'], logger);
    expect([...callable]).toEqual(['typesafe']);
  });

  it('returns an empty set without a key lookup for no providers', async () => {
    const callable = await resolveCallableDecisionProviders('user-1', [], logger);
    expect(callable.size).toBe(0);
    expect(getEffectiveLLMApiKeys).not.toHaveBeenCalled();
  });

  it('rejects when the key lookup fails, rather than failing open', async () => {
    getEffectiveLLMApiKeys.mockRejectedValue(new Error('db'));
    await expect(resolveCallableDecisionProviders('user-1', ['openai'], logger)).rejects.toThrow('db');
  });
});
