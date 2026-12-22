import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatModels, type IMessage } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { BaseBedrockBackend } from './base';
import type { ICompletionResponseChunk } from '../backend';

vi.mock('../modelSunsetMetrics', () => ({
  recordDeprecatedModelRequest: vi.fn().mockResolvedValue(undefined),
}));

const RETIRED_SONNET = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
const SUCCESSOR = 'global.anthropic.claude-sonnet-5-5';
const payloadBuilt = new Error('payload built');

class PayloadProbe extends BaseBedrockBackend {
  // Stops complete() at the first request it would send, recording the id it was built for.
  getPayload = vi.fn((_model: string): { modelId: string; contentType: string; accept: string; body: string } => {
    throw payloadBuilt;
  });
  formatMessages = (messages: IMessage[]) => messages;
  translateChunk = (_model: string, chunk: unknown) => ({ done: true, chunk: chunk as ICompletionResponseChunk });
  translateStreamChunk = this.translateChunk;
  pushToolMessages = () => undefined;
  getModelInfo = async () => [];
}

async function sentModel(requested: string): Promise<string> {
  const backend = new PayloadProbe();
  await backend
    .complete(requested, [{ role: 'user', content: 'hello' }], {}, async () => undefined)
    .catch(err => {
      if (err !== payloadBuilt) throw err;
    });
  return backend.getPayload.mock.calls[0][0];
}

describe('Bedrock complete() with a retired model id', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends the successor, not the id Bedrock refuses as Legacy', async () => {
    expect(await sentModel(RETIRED_SONNET)).toBe(SUCCESSOR);
  });

  it('names the backstop and a calling frame in the sunset warning', async () => {
    const warn = vi.spyOn(Logger.globalInstance, 'warn');

    await sentModel(RETIRED_SONNET);

    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/\[model-sunset\].*bedrock backstop, caller: at /));
  });

  it('sends a current id unchanged and logs nothing', async () => {
    const warn = vi.spyOn(Logger.globalInstance, 'warn');

    expect(await sentModel(ChatModels.CLAUDE_5_5_SONNET_BEDROCK)).toBe(ChatModels.CLAUDE_5_5_SONNET_BEDROCK);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[model-sunset]'));
  });
});
