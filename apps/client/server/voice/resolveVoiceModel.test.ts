import { describe, expect, it } from 'vitest';
import { ModelBackend, type ModelInfo } from '@bike4mind/common';
import { pickModelRoute } from './resolveVoiceModel';

const model = (id: string, backend: ModelBackend, extra: Partial<ModelInfo> = {}) =>
  ({ id, backend, ...extra }) as unknown as ModelInfo;
const always = () => true;

describe('pickModelRoute', () => {
  const direct = model('claude-haiku-5-5', ModelBackend.Anthropic);
  const bedrock = model('global.anthropic.claude-haiku-5-5', ModelBackend.Bedrock);

  it('keeps the requested id when it can run', () => {
    expect(pickModelRoute('claude-haiku-5-5', [direct, bedrock], always)).toBe('claude-haiku-5-5');
  });

  it('switches to the Bedrock route when the direct one is not listed', () => {
    expect(pickModelRoute('claude-haiku-5-5', [bedrock], always)).toBe('global.anthropic.claude-haiku-5-5');
  });

  it('switches route when the direct id is listed but disabled or has no backend', () => {
    expect(pickModelRoute('claude-haiku-5-5', [{ ...direct, disabled: true } as ModelInfo, bedrock], always)).toBe(
      'global.anthropic.claude-haiku-5-5'
    );
    expect(pickModelRoute('claude-haiku-5-5', [direct, bedrock], m => m.backend === ModelBackend.Bedrock)).toBe(
      'global.anthropic.claude-haiku-5-5'
    );
  });

  it('returns null when no route of the model can run', () => {
    const other = model('global.anthropic.claude-sonnet-5', ModelBackend.Bedrock);
    expect(pickModelRoute('claude-haiku-5-5', [other], always)).toBeNull();
    expect(pickModelRoute('claude-haiku-5-5', [{ ...bedrock, disabled: true } as ModelInfo], always)).toBeNull();
  });
});
