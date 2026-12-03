import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IMessage } from '@bike4mind/common';

// A client-run tool loop echoes Gemini's thought_signature on its tool_use blocks; only a Gemini
// backend may receive it.
let capturedMessages: IMessage[] | undefined;

vi.mock('./apiKeyService', () => ({ getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) }));
vi.mock('./creditService', async importOriginal => ({
  ...(await importOriginal<typeof import('./creditService')>()),
  subtractCredits: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/llm-adapters', () => ({
  buildApiKeyTable: (keys: object) => keys,
  reasonsWithinOutputBudget: vi.fn(() => false),
  isAdaptiveThinkingByDefault: vi.fn(() => false),
  resolveOutputMaxTokens: vi.fn(
    ({ requested, fallback }: { requested?: number; fallback: number }) => requested ?? fallback
  ),
  getAvailableModels: vi.fn().mockResolvedValue([
    { id: 'gemini-model', type: 'text', backend: 'gemini' },
    { id: 'openai-model', type: 'text', backend: 'openai' },
    { id: 'anthropic-model', type: 'text', backend: 'anthropic' },
    { id: 'gemini-family-model', type: 'text', backend: 'openai', adapterFamily: 'gemini' },
    { id: 'openai-family-model', type: 'text', backend: 'gemini', adapterFamily: 'openai-chat' },
  ]),
  getLlmByModel: vi.fn(() => ({
    currentModel: '',
    complete: vi.fn(
      async (
        _model: unknown,
        messages: IMessage[],
        _options: unknown,
        onChunk: (text: string[], info: object) => Promise<void>
      ) => {
        capturedMessages = messages;
        await onChunk([''], { inputTokens: 100, outputTokens: 50 });
      }
    ),
  })),
}));
const settingsFns = vi.hoisted(() => ({
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: vi.fn(() => false),
  getSettingsByNames: vi.fn(),
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  usdToCredits: vi.fn(() => 10),
  usdToCreditsStochastic: vi.fn(() => 10),
  getSettingsMap: settingsFns.getSettingsMap,
  getSettingsValue: settingsFns.getSettingsValue,
  getSettingsByNames: settingsFns.getSettingsByNames,
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: settingsFns.getSettingsMap,
  getSettingsValue: settingsFns.getSettingsValue,
  getSettingsByNames: settingsFns.getSettingsByNames,
}));
vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  getTextModelCost: vi.fn(() => 0.001),
}));

import { executeCompletion } from './cliCompletions';

const db = {
  adminSettings: {},
  apiKeys: {},
  spendFreezes: { findActiveForSubject: async () => null },
  creditTransactions: {},
  users: {
    incrementCredits: vi.fn().mockResolvedValue({ id: 'user1', currentCredits: 100 }),
    findById: vi.fn().mockResolvedValue({ id: 'user1', currentCredits: 100 }),
  },
} as unknown as Parameters<typeof executeCompletion>[0]['db'];

const toolUse = { type: 'tool_use', id: 't1', name: 'find_places', input: { q: 'austin' }, thought_signature: 'c2ln' };

async function sentToolUse(model: string) {
  await executeCompletion({
    userId: 'user1',
    model,
    messages: [
      { role: 'user', content: 'take me to austin' },
      { role: 'assistant', content: [toolUse] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'austin' }] },
    ] as IMessage[],
    onChunk: vi.fn().mockResolvedValue(undefined),
    db,
  });
  const content = capturedMessages![1].content;
  return Array.isArray(content) ? content[0] : content;
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedMessages = undefined;
});

describe('executeCompletion - echoed Gemini thought_signature', () => {
  it.each(['gemini-model', 'gemini-family-model'])('passes it to %s unchanged', async model => {
    expect(await sentToolUse(model)).toEqual(toolUse);
  });

  it.each(['openai-model', 'anthropic-model', 'openai-family-model'])(
    'strips it from the request to %s',
    async model => {
      const { thought_signature: _geminiOnly, ...rest } = toolUse;
      const sent = await sentToolUse(model);
      expect(sent).toEqual(rest);
      expect(sent).not.toHaveProperty('thought_signature');
    }
  );
});
