import { describe, expect, it, vi } from 'vitest';
import type { ServerAgentDefinition } from '@bike4mind/services/llm';
import { createModelAdmission } from '@bike4mind/services/llm/modelAdmission';
import { admitAgentDefinitions, modelRefusalFailure } from './agentExecutor.modelAdmission';

const def = (model: string, fallbackModels?: string[]) =>
  ({ name: model, model, fallbackModels }) as ServerAgentDefinition;
const admission = { admits: async (id: string) => !id.startsWith('gated') };

describe('admitAgentDefinitions', () => {
  it('keeps an agent whose models are all admitted unchanged', async () => {
    expect(await admitAgentDefinitions([def('a', ['b'])], admission)).toEqual([def('a', ['b'])]);
  });

  it('promotes the first admitted fallback when the preferred model is not admitted', async () => {
    const [agent] = await admitAgentDefinitions([def('gated-x', ['gated-y', 'b', 'c'])], admission);
    expect(agent.model).toBe('b');
    expect(agent.fallbackModels).toEqual(['c']);
  });

  it('drops an agent with no admitted model', async () => {
    expect(await admitAgentDefinitions([def('gated-x', ['gated-y']), def('gated-z')], admission)).toEqual([]);
  });

  it.each([
    ['claude-sonnet-4-6', true],
    ['claude-sonnet-4-6', false],
    ['claude-3-5-sonnet-20241022', true],
    ['claude-3-5-sonnet-20241022', false],
  ])('checks canonical admission for %s when admitted is %s', async (model, allowed) => {
    const admits = vi.fn(async () => allowed);

    const result = await admitAgentDefinitions([def(model)], { admits });

    expect(admits).toHaveBeenCalledExactlyOnceWith('claude-sonnet-4-6');
    expect(result.map(agent => agent.model)).toEqual(allowed ? ['claude-sonnet-4-6'] : []);
  });

  it('promotes an allowed fallback when a retired preferred model resolves to a gated successor', async () => {
    const admits = vi.fn(async (model: string) => model !== 'claude-sonnet-4-6');

    const [agent] = await admitAgentDefinitions(
      [def('claude-3-5-sonnet-20241022', ['gpt-5.5', 'claude-3-7-sonnet-20250219'])],
      { admits }
    );

    expect(agent.model).toBe('gpt-5.5');
    expect(agent.fallbackModels).toEqual([]);
    expect(admits.mock.calls.map(([model]) => model)).toEqual(['claude-sonnet-4-6', 'gpt-5.5', 'claude-sonnet-4-6']);
  });

  it('moves a run started with an API key off a model blocked for free API use', async () => {
    const admissionFor = (viaApiKey: boolean) =>
      createModelAdmission({
        user: {},
        configs: [],
        freeTierAllowedModels: Object.assign(new Set(['claude-sonnet-4-6', 'gpt-5.5']), {
          apiBlockedModels: ['claude-sonnet-*'],
        }),
        call: { feature: 'chat', viaApiKey },
        getEntitlements: async () => ['base'],
      });
    // A retired id that resolves to the blocked model, so the check has to be on the final id.
    const agent = def('claude-3-5-sonnet-20241022', ['gpt-5.5']);

    expect((await admitAgentDefinitions([agent], admissionFor(false)))[0].model).toBe('claude-sonnet-4-6');
    expect((await admitAgentDefinitions([agent], admissionFor(true)))[0].model).toBe('gpt-5.5');
  });

  it('canonicalizes an allowed retired fallback after dropping the gated preferred model', async () => {
    const [agent] = await admitAgentDefinitions([def('gated-model', ['claude-3-5-sonnet-20241022'])], admission);

    expect(agent.model).toBe('claude-sonnet-4-6');
    expect(agent.fallbackModels).toEqual([]);
  });
});

describe('modelRefusalFailure', () => {
  const refusalFor = (viaApiKey: boolean) =>
    createModelAdmission({
      user: {},
      configs: [],
      freeTierAllowedModels: Object.assign(new Set(viaApiKey ? ['claude-fable-5-2'] : []), {
        apiBlockedModels: ['claude-fable-*'],
      }),
      call: { feature: 'chat', viaApiKey },
      getEntitlements: async () => ['base'],
    })
      .assert('claude-fable-5-2')
      .then(
        () => Promise.reject(new Error('expected a refusal')),
        (error: Error) => error
      );

  it('lets the API show why a run on a blocked model was refused', async () => {
    const failure = modelRefusalFailure(await refusalFor(true));
    expect(failure.message).toContain('is not available to free accounts through the API');
    expect(failure.callerSafe).toBe(true);
  });

  it('lets the API show a free-tier model refusal', async () => {
    expect(modelRefusalFailure(await refusalFor(false))).toMatchObject({ callerSafe: true });
  });

  it('keeps any other error sanitized', () => {
    expect(modelRefusalFailure(new Error('connect failed at 10.0.0.1'))).toEqual({
      message: 'connect failed at 10.0.0.1',
    });
  });
});
