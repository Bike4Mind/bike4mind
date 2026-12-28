import { describe, expect, it, vi } from 'vitest';
import { MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE, ORG_MODEL_NOT_ALLOWED_ERROR_CODE } from '@bike4mind/common';
import { BadRequestError, ForbiddenError } from '@bike4mind/utils';
import type { ToolContext } from '../base/types';
import { createModelAdmission } from '../../modelAdmission';
import { toolModelRefusal } from './toolModelRefusal';

const createContext = () => ({
  logger: { warn: vi.fn(), error: vi.fn() } as unknown as ToolContext['logger'],
});

const refusingWith = (error: Error) => ({
  assert: vi.fn(async (_modelId: string) => {
    throw error;
  }),
});

describe('toolModelRefusal', () => {
  it('returns null when the model is admitted', async () => {
    const context = createContext();
    const admission = { assert: vi.fn(async (_modelId: string) => {}) };

    await expect(toolModelRefusal(context, admission, 'gpt-image-2', 'image_generation')).resolves.toBeNull();
    expect(admission.assert).toHaveBeenCalledWith('gpt-image-2');
    expect(context.logger.warn).not.toHaveBeenCalled();
  });

  it('returns a free-tier refusal as the tool result, logged at warn', async () => {
    const context = createContext();
    const refusal = new ForbiddenError('Model "flux-pro-1.1-ultra" requires a paid plan.', {
      errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
    });

    await expect(
      toolModelRefusal(context, refusingWith(refusal), 'flux-pro-1.1-ultra', 'image_generation')
    ).resolves.toMatch(/^Error: Model "flux-pro-1.1-ultra" requires a paid plan\. .*Do not retry it this turn/);
    expect(context.logger.warn).toHaveBeenCalledWith(expect.stringContaining('[image_generation]'), {
      modelId: 'flux-pro-1.1-ultra',
    });
    expect(context.logger.error).not.toHaveBeenCalled();
  });

  it('does not suggest another model when the rule refuses API keys', async () => {
    const admission = createModelAdmission({
      user: { tags: [] },
      configs: [],
      freeTierAllowedModels: Object.assign(new Set(['gpt-image-2']), {
        featureRules: { image: { allowApiKey: false } },
      }),
      getEntitlements: async () => ['base'],
    });
    const refusal = (model: string, viaApiKey: boolean) =>
      toolModelRefusal(createContext(), admission, model, 'image_generation', { feature: 'image', viaApiKey });

    await expect(refusal('gpt-image-2', false)).resolves.toBeNull();
    await expect(refusal('paid-image', false)).resolves.toContain('free-tier model');
    for (const model of ['gpt-image-2', 'paid-image']) {
      const text = await refusal(model, true);
      expect(text).toMatch(/^Error: .*with an API key requires a paid plan.*Do not retry it this turn/);
      expect(text).not.toContain('free-tier model');
    }
  });

  it('returns an org-policy refusal as the tool result, logged at warn', async () => {
    const context = createContext();
    const refusal = new ForbiddenError('Model "flux-pro-1.1-ultra" is not allowed by your organization', {
      errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
    });

    await expect(
      toolModelRefusal(context, refusingWith(refusal), 'flux-pro-1.1-ultra', 'image_generation')
    ).resolves.toMatch(
      /^Error: Model "flux-pro-1\.1-ultra" is not allowed by your organization This .*organization allows/
    );
    expect(context.logger.warn).toHaveBeenCalledWith(expect.stringContaining('not allowed by the organization'), {
      modelId: 'flux-pro-1.1-ultra',
    });
    expect(context.logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ['a ForbiddenError without the subscription code', new ForbiddenError('Model "x" is not accessible')],
    ['a disabled model', new BadRequestError('Model "x" is currently unavailable')],
    ['an unexpected failure', new Error('database unavailable')],
  ])('rethrows %s', async (_label, error) => {
    const context = createContext();

    await expect(toolModelRefusal(context, refusingWith(error), 'x', 'image_generation')).rejects.toBe(error);
    expect(context.logger.warn).not.toHaveBeenCalled();
  });
});
