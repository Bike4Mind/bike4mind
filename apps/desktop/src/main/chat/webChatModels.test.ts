import { describe, expect, it } from 'vitest';
import {
  LOCAL_MODEL_IN_WEB_CHAT,
  localModelsForWebChat,
  readPublicModelPage,
  selectWebChatModels,
  webChatModelRefusal,
} from './webChatModels';

const row = (fields: Record<string, unknown> = {}) => ({
  id: 'gpt-5',
  name: 'GPT-5',
  type: 'text',
  backend: 'openai',
  context_window: 400_000,
  max_output_tokens: 128_000,
  supports_tools: true,
  supports_vision: true,
  ...fields,
});

describe('readPublicModelPage', () => {
  it('returns the rows and the next cursor', () => {
    expect(readPublicModelPage({ data: [row()], next_cursor: 'c2' })).toEqual({ rows: [row()], nextCursor: 'c2' });
    expect(readPublicModelPage({ data: [], next_cursor: '' })).toEqual({ rows: [], nextCursor: null });
  });

  it.each([null, [], {}, { data: 'x' }])('rejects a body that is not a page: %j', wire => {
    expect(readPublicModelPage(wire)).toBeNull();
  });
});

describe('selectWebChatModels', () => {
  it('maps text rows, keeping models without tool support since the server runs the turn', () => {
    const models = selectWebChatModels([
      row(),
      row({ id: 'o3-mini', name: '', supports_tools: false, supports_vision: undefined }),
      row({ id: 'dall-e-3', type: 'image' }),
    ]);
    expect(models).toEqual([
      {
        id: 'gpt-5',
        name: 'GPT-5',
        backend: 'openai',
        contextWindow: 400_000,
        maxOutputTokens: 128_000,
        supportsVision: true,
        supportsTools: true,
        supportsReasoningEffort: false,
      },
      {
        id: 'o3-mini',
        name: 'o3-mini',
        backend: 'openai',
        contextWindow: 400_000,
        maxOutputTokens: 128_000,
        supportsTools: false,
        supportsReasoningEffort: false,
      },
    ]);
  });

  it('keeps a row whose backend this build does not know, and drops malformed or repeated rows', () => {
    const models = selectWebChatModels([row({ backend: 'new-provider' }), row(), null, 'x', row({ id: 7 })]);
    expect(models.map(model => [model.id, model.backend])).toEqual([['gpt-5', 'new-provider']]);
  });

  it('leaves out sizes that are not positive numbers', () => {
    const [model] = selectWebChatModels([row({ context_window: 0, max_output_tokens: 'big' })]);
    expect(model).not.toHaveProperty('contextWindow');
    expect(model).not.toHaveProperty('maxOutputTokens');
  });
});

describe('localModelsForWebChat', () => {
  it('marks every device model unavailable with the reason', () => {
    expect(
      localModelsForWebChat([{ id: 'local:ollama:qwen', name: 'qwen', unavailable: 'still listing', pending: true }])
    ).toEqual([{ id: 'local:ollama:qwen', name: 'qwen', unavailable: LOCAL_MODEL_IN_WEB_CHAT, pending: true }]);
  });
});

describe('webChatModelRefusal', () => {
  const offered = [
    { id: 'gpt-5', name: 'GPT-5' },
    { id: 'local:ollama:qwen', name: 'qwen', unavailable: LOCAL_MODEL_IN_WEB_CHAT },
  ];

  it('leaves the server reason alone when the model is offered', () => {
    expect(webChatModelRefusal('gpt-5', offered)).toBeNull();
  });

  it('names a model the server no longer offers, or one only this device runs', () => {
    expect(webChatModelRefusal('gpt-4', offered)).toBe(
      'gpt-4 is not available in this synced chat. Pick another model and send again.'
    );
    expect(webChatModelRefusal('local:ollama:qwen', offered)).toMatch(/^local:ollama:qwen is not available/);
  });
});
