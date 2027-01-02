import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ModelInfo } from '@bike4mind/common';
import { getThemeConfig } from '../../../utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });

const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

let llmState: Record<string, unknown> = {};
const setLLM = vi.hoisted(() => vi.fn());

vi.mock('@client/app/contexts/LLMContext', () => {
  // useLLM is called both as a selector hook and as a store handle (`useLLM.setState`).
  const useLLM = Object.assign(
    (selector?: (s: Record<string, unknown>) => unknown) => (selector ? selector(llmState) : llmState),
    { setState: setLLM }
  );
  return { useLLM };
});

// The modal reads adminAiConfig to decide whether the admin assistant's model is locked (modelLock.ts).
vi.mock('@client/app/hooks/data/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/hooks/data/settings')>()),
  useGetSettingsValue: () => undefined,
}));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: 'session-1' }),
}));

vi.mock('@client/app/hooks/data/useModelStats', () => ({
  useModelStats: () => ({ data: undefined, isLoading: false }),
}));

vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: {} }),
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ user: { id: 'user-1' } }),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {},
}));

vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => false }),
}));

vi.mock('@client/app/utils/sessionsAPICalls', () => ({
  updateSessionToServer: vi.fn().mockResolvedValue(undefined),
}));

// Heavy children whose own context chains are irrelevant to the size row.
vi.mock('./ToolsSection', () => ({ default: () => <div data-testid="tools-section" /> }));
vi.mock('./ResearchConfigPanel', () => ({ ResearchConfigPanel: () => <div data-testid="research-config" /> }));
vi.mock('./AudioGenerationSettings', () => ({ AudioGenerationSettings: () => <div data-testid="audio-settings" /> }));
vi.mock('../ImageTemplates/ImageTemplatePanel', () => ({
  ImageTemplatePanel: () => <div data-testid="image-templates" />,
}));
// Opens the details screen on the active model, which is where the editable slider lives.
vi.mock('../ModelSelection', () => ({
  default: ({ onSettingsClick }: { onSettingsClick: (model: ModelInfo) => void }) => (
    <button
      data-testid="open-details-active"
      onClick={() => onSettingsClick(modelInfoRows[0] as unknown as ModelInfo)}
    />
  ),
  getModelBackend: () => 'Anthropic',
}));
vi.mock('@client/app/components/help', async () => ({
  ContextHelpButton: () => null,
  FieldTooltip: ({ content, ...props }: { content: React.ReactNode; 'data-testid'?: string }) => (
    <span data-testid={props['data-testid']}>{content}</span>
  ),
  FIELD_TOOLTIPS: (await import('@client/app/components/help/fieldTooltips')).FIELD_TOOLTIPS,
}));

// Mutated per test; read through the hoisted reference by the useModelInfo mock.
const modelInfoRows = vi.hoisted(() => [
  {
    id: 'claude-model',
    name: 'Claude Model',
    type: 'text',
    contextWindow: 1_000_000,
    max_tokens: 128_000,
    acceptsSamplingParams: undefined as boolean | undefined,
  },
]);

vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ data: modelInfoRows }),
}));

import { AdvancedAIModal } from './AdvancedAIModal';

const renderDetails = () => {
  llmState = {
    model: 'claude-model',
    temperature: 0.4,
    max_tokens: 8192,
    tools: [],
    researchMode: undefined,
    addResearchConfiguration: vi.fn(),
    removeResearchConfiguration: vi.fn(),
    updateResearchConfiguration: vi.fn(),
  };
  render(
    <TestWrapper>
      <AdvancedAIModal
        open
        onClose={vi.fn()}
        spokenWords={0}
        setSpokenWords={vi.fn()}
        stream
        setStream={vi.fn()}
        voiceOver={false}
        onRollDice={vi.fn()}
      />
    </TestWrapper>
  );
  fireEvent.click(screen.getByTestId('open-details-active'));
  return screen.getByTestId('ai-settings-temperature-input').querySelector('input')!;
};

describe('AdvancedAIModal - temperature on default-sampling models', () => {
  beforeEach(() => {
    modelInfoRows[0].acceptsSamplingParams = undefined;
    setLLM.mockClear();
  });

  it('shows the control disabled and empty, leaving the stored value alone', () => {
    modelInfoRows[0].acceptsSamplingParams = false;
    const input = renderDetails();

    expect(input).toBeDisabled();
    expect(input.value).toBe('');
    expect(input).toHaveAttribute('placeholder', 'Default');
    expect(screen.getByTestId('field-tooltip-temperature')).toHaveTextContent(
      "This model uses its default sampling, so temperature doesn't apply. Your setting is kept for models that use it."
    );
    expect(setLLM).not.toHaveBeenCalledWith(expect.objectContaining({ temperature: expect.anything() }));
  });

  it('keeps an unflagged model enabled with the stored value', () => {
    const input = renderDetails();

    expect(input).toBeEnabled();
    expect(input.value).toBe('0.4');
    expect(input).not.toHaveAttribute('placeholder');
    expect(screen.getByTestId('field-tooltip-temperature')).toHaveTextContent('Controls randomness');
  });
});
