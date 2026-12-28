import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { render, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { ChatModels, ModelBackend, type ModelInfo } from '@bike4mind/common';
import type { ResearchModeConfiguration } from '@client/app/types/ResearchMode';

/**
 * The Research Mode config card must hide the sampling-param
 * inputs (Temperature / Top P / Frequency penalty) for models that reject them -
 * the newer Anthropic models in NO_TEMPERATURE_MODELS (Opus 4.7/4.8, Sonnet 5,
 * Fable 5) - while still showing Max Tokens, which every model supports.
 *
 * Uses the real NO_TEMPERATURE_MODELS set from @bike4mind/common (browser-safe)
 * and mocks useAccessibleModels, useAdminSettings and ModelSelection to avoid
 * their deep provider/query chains.
 */

const baseModels = [
  { id: ChatModels.GPT4_1, name: 'GPT-4.1', type: 'text', contextWindow: 1_000_000, max_tokens: 32_768 },
  {
    id: ChatModels.CLAUDE_4_8_OPUS,
    name: 'Claude Opus 4.8',
    type: 'text',
    contextWindow: 1_000_000,
    max_tokens: 128_000,
  },
  {
    id: ChatModels.CLAUDE_4_6_SONNET,
    name: 'Claude Sonnet 4.6',
    type: 'text',
    contextWindow: 1_000_000,
    max_tokens: 64_000,
    acceptsSamplingParams: false,
  },
] as ModelInfo[];

const mocks = vi.hoisted(() => ({
  textModels: [] as unknown[],
  settings: {} as Record<string, unknown>,
  pickerProps: vi.fn(),
}));

vi.mock('@client/app/hooks/useAccessibleModels', () => ({
  useAccessibleModels: () => ({ accessibleTextModels: mocks.textModels }),
}));

vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettings: () => ({
    getSetting: (key: string) => mocks.settings[key],
    getSettingObject: (key: string, fallback: unknown) => mocks.settings[key] ?? fallback,
  }),
}));

vi.mock('@client/app/components/Session/ModelSelection', () => ({
  default: (props: { setModel: (id: string) => void; onSelectionComplete?: () => void; stickyHeader?: ReactNode }) => {
    mocks.pickerProps(props);
    return (
      <>
        {props.stickyHeader}
        <button
          type="button"
          data-testid="stub-pick"
          onClick={() => {
            props.setModel('picked-model');
            props.onSelectionComplete?.();
          }}
        />
      </>
    );
  },
}));

import { ResearchConfigPanel } from './ResearchConfigPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const makeConfig = (model: ResearchModeConfiguration['model']): ResearchModeConfiguration => ({
  id: 'cfg-1',
  enabled: true,
  model,
  parameters: { temperature: 0.7, maxTokens: 4096, topP: 1, frequencyPenalty: 0 },
});

beforeEach(() => {
  mocks.textModels = baseModels;
  mocks.settings = { recommendedModelIds: ['not-in-the-list'] };
  mocks.pickerProps.mockClear();
});

const renderPanel = (model: ResearchModeConfiguration['model']) =>
  render(<ResearchConfigPanel index={0} config={makeConfig(model)} onUpdate={vi.fn()} onRemove={vi.fn()} />, {
    wrapper: Wrapper,
  });

describe('ResearchConfigPanel sampling-param gating', () => {
  it('shows all sampling params for a model that supports them', () => {
    const { queryByTestId } = renderPanel(ChatModels.GPT4_1);
    expect(queryByTestId('research-param-temperature')).toBeTruthy();
    expect(queryByTestId('research-param-top-p')).toBeTruthy();
    expect(queryByTestId('research-param-frequency-penalty')).toBeTruthy();
    expect(queryByTestId('research-param-max-tokens')).toBeTruthy();
  });

  it('hides sampling params for a NO_TEMPERATURE model but keeps Max Tokens', () => {
    const { queryByTestId } = renderPanel(ChatModels.CLAUDE_4_8_OPUS);
    expect(queryByTestId('research-param-temperature')).toBeNull();
    expect(queryByTestId('research-param-top-p')).toBeNull();
    expect(queryByTestId('research-param-frequency-penalty')).toBeNull();
    // Max Tokens is supported by every model and must still render.
    expect(queryByTestId('research-param-max-tokens')).toBeTruthy();
  });

  it('shows Temperature and Top P disabled and empty for a default-sampling model', async () => {
    const onUpdate = vi.fn();
    const { getByTestId, findByRole } = render(
      <ResearchConfigPanel
        index={0}
        config={makeConfig(ChatModels.CLAUDE_4_6_SONNET)}
        onUpdate={onUpdate}
        onRemove={vi.fn()}
      />,
      { wrapper: Wrapper }
    );
    for (const testId of ['research-param-temperature', 'research-param-top-p']) {
      const input = getByTestId(testId).querySelector('input')!;
      expect(input.disabled).toBe(true);
      expect(input.value).toBe('');
      expect(input.placeholder).toBe('Default');
    }
    expect(onUpdate).not.toHaveBeenCalled();

    fireEvent.mouseOver(getByTestId('research-param-top-p-tooltip'));
    expect((await findByRole('tooltip')).textContent).toBe(
      "This model uses its default sampling, so temperature and Top P don't apply. Your settings are kept for models that use them."
    );
  });

  it('keeps an unflagged model enabled with its stored values and no tooltip', () => {
    const { getByTestId, queryByTestId } = renderPanel(ChatModels.GPT4_1);
    const input = getByTestId('research-param-temperature').querySelector('input')!;
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('0.7');
    expect(queryByTestId('research-param-temperature-tooltip')).toBeNull();
  });

  it('does not propagate NaN when a parameter input is cleared', () => {
    const onUpdate = vi.fn();
    const { getByTestId } = render(
      <ResearchConfigPanel index={0} config={makeConfig(ChatModels.GPT4_1)} onUpdate={onUpdate} onRemove={vi.fn()} />,
      { wrapper: Wrapper }
    );
    const input = getByTestId('research-param-temperature').querySelector('input');
    expect(input).toBeTruthy();
    fireEvent.change(input!, { target: { value: '' } });
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

/**
 * A long name like "Claude Opus 4.8" can be cut off in the model button. The button is
 * wrapped in a Tooltip so the full name stays discoverable on hover.
 */
describe('ResearchConfigPanel model-name tooltip', () => {
  it('surfaces the full model name in a tooltip on hover', async () => {
    const { getByTestId, findByRole } = renderPanel(ChatModels.CLAUDE_4_8_OPUS);

    fireEvent.mouseOver(getByTestId('research-model-select'));

    const tooltip = await findByRole('tooltip');
    expect(tooltip.textContent).toContain('Claude Opus 4.8');
  });
});

describe('ResearchConfigPanel model picker', () => {
  it('opens the shared picker for this slot only on click', () => {
    const { getByTestId, getByRole, queryByTestId } = renderPanel(ChatModels.CLAUDE_4_8_OPUS);
    expect(queryByTestId('stub-pick')).toBeNull();

    fireEvent.click(getByTestId('research-model-select'));

    expect(getByTestId('stub-pick')).toBeTruthy();
    expect(getByRole('dialog', { name: 'Configuration 1 model' })).toBeTruthy();
    const props = mocks.pickerProps.mock.calls[0][0];
    expect(props).toMatchObject({
      model: ChatModels.CLAUDE_4_8_OPUS,
      modelFilter: 'text',
      imageModel: false,
      hideManageModels: true,
    });
    expect(props).not.toHaveProperty('onModelFilterChange');
  });

  it('updates only the model and closes the picker on pick', () => {
    const onUpdate = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <ResearchConfigPanel index={0} config={makeConfig(ChatModels.GPT4_1)} onUpdate={onUpdate} onRemove={vi.fn()} />,
      { wrapper: Wrapper }
    );
    fireEvent.click(getByTestId('research-model-select'));
    fireEvent.click(getByTestId('stub-pick'));

    expect(onUpdate.mock.calls).toEqual([[{ model: 'picked-model' }]]);
    expect(queryByTestId('research-model-modal')).toBeNull();
  });

  it('closes without an update when nothing is picked', () => {
    const onUpdate = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <ResearchConfigPanel index={0} config={makeConfig(ChatModels.GPT4_1)} onUpdate={onUpdate} onRemove={vi.fn()} />,
      { wrapper: Wrapper }
    );
    fireEvent.click(getByTestId('research-model-select'));
    fireEvent.click(getByTestId('research-model-close'));

    expect(queryByTestId('research-model-modal')).toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['the label', 'Retired Model', 'Retired Model'],
    ['the raw id when there is no label', undefined, ChatModels.GPT4_1],
  ])('names a model missing from the list by %s', (_case, label, expected) => {
    mocks.textModels = [];
    const { getByTestId } = render(
      <ResearchConfigPanel
        index={0}
        config={{ ...makeConfig(ChatModels.GPT4_1), label }}
        onUpdate={vi.fn()}
        onRemove={vi.fn()}
      />,
      { wrapper: Wrapper }
    );
    expect(getByTestId('research-model-select').textContent).toBe(expected);
  });
});

describe('ResearchConfigPanel default model for + Add', () => {
  const model = (id: string, extra: Partial<ModelInfo> = {}) => ({ id, name: id, type: 'text', ...extra }) as ModelInfo;
  const older = model('older', { rank: 0, isSuperseded: true });
  const disabled = model('disabled', { rank: 1, disabled: true });
  const second = model('second', { rank: 3 });
  const first = model('first', { rank: 2 });

  const add = () => {
    const onUpdate = vi.fn();
    const { getByText } = render(<ResearchConfigPanel index={0} onUpdate={onUpdate} onRemove={vi.fn()} />, {
      wrapper: Wrapper,
    });
    fireEvent.click(getByText('+ Add'));
    return onUpdate.mock.calls[0][0];
  };

  it.each([
    ['the recommended model', [older, first, second], ['second'], 'second'],
    ['by recommended order over list order', [first, second], ['second', 'first'], 'second'],
    ['the next recommended model past an older one', [older, first, second], ['older', 'second'], 'second'],
    ['the next recommended model past a disabled one', [disabled, first, second], ['disabled', 'second'], 'second'],
    ['the top sorted current model with no match', [older, disabled, second, first], ['unknown'], 'first'],
    ['an older model when no current one exists', [disabled, older], ['unknown'], 'older'],
  ])('picks %s', (_case, models, recommendedIds, expected) => {
    mocks.textModels = models;
    mocks.settings = { recommendedModelIds: recommendedIds };
    expect(add().model).toBe(expected);
  });

  it('picks the id the picker shows when one model is offered under two Bedrock ids', () => {
    const twin = { name: 'Claude', rank: 1, backend: ModelBackend.Bedrock };
    mocks.textModels = [model('anthropic.claude-x', twin), model('global.anthropic.claude-x', twin)];
    expect(add().model).toBe('global.anthropic.claude-x');
  });

  it('follows the default model setting when no recommended models are set', () => {
    mocks.textModels = [first, second];
    mocks.settings = { DefaultAPIModel: 'second' };
    expect(add().model).toBe('second');
  });

  it('leaves the model key out when there are no models', () => {
    mocks.textModels = [];
    const update = add();
    expect(update.enabled).toBe(true);
    expect(update).not.toHaveProperty('model');
  });
});
