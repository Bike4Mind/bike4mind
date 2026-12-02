import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageModels, type ModelInfo, type TutorialStep } from '@bike4mind/common';
import { buildModelSelectionPatch } from '@client/app/utils/aiSettingsUtils';
import { useLLM } from '@client/app/contexts/LLMContext';
import type { TutorialStepProps } from '../types';
import { ModelSwitchStep } from './ModelSwitchStep';

// The real LLM store, so these cover what storage keeps and what leaving the notebook restores.
vi.mock('@client/app/components/Session/AISettings/useAdvancedAISettingsStore', () => ({
  useAdvancedAISettings: Object.assign(
    (selector: (state: { showAdvancedSettings: boolean }) => boolean) => selector({ showAdvancedSettings: false }),
    {
      getState: () => ({
        showAdvancedSettings: false,
        setShowAdvancedSettings: () => {},
        modelDetailsOpen: false,
        setModelDetailsOpen: () => {},
      }),
    }
  ),
}));

const STEP: TutorialStep = {
  id: 'switch',
  type: 'model-switch',
  body: 'Pick another model.',
  anchor: 'ai-settings-btn',
};

const model = (id: string, type: ModelInfo['type'] = 'text') =>
  ({ id, name: id, type, contextWindow: 200_000, max_tokens: 16_384 }) as ModelInfo;
const preferred = model('preferred');
const picked = model('picked');
const pinned = model('pinned');

// The three store writes the app makes around a tour notebook.
const pickInPicker = (info: ModelInfo) => act(() => useLLM.getState().setLLM(buildModelSelectionPatch(info)));
const enterNotebookPinnedTo = (id: string) => useLLM.getState().selectSessionModel(id);
const leaveNotebook = () => useLLM.getState().selectSessionModel(null);

const persisted = () => {
  const stored: unknown = JSON.parse(localStorage.getItem('llm-settings') ?? '{}');
  return stored;
};

const reload = async () => {
  const snapshot = localStorage.getItem('llm-settings');
  useLLM.getState().resetSettings();
  localStorage.setItem('llm-settings', snapshot ?? '{}');
  await useLLM.persist.rehydrate();
};

function renderStep() {
  const props = {
    step: STEP,
    sessionId: 's1',
    quests: [],
    complete: vi.fn(),
    advance: vi.fn(),
    setAnchor: vi.fn(),
    markDone: vi.fn(),
    sheetFileId: vi.fn(),
  } satisfies TutorialStepProps;
  return { ...props, ...render(<ModelSwitchStep {...props} />) };
}

const expectDefault = (state: unknown) =>
  expect(state).toMatchObject({
    model: preferred.id,
    lastUsedTextModel: preferred.id,
    max_tokens: 4096,
    temperature: 0.4,
  });

describe('ModelSwitchStep keeps the new-chat default', () => {
  beforeEach(() => {
    localStorage.clear();
    useLLM.getState().resetSettings();
    useLLM.getState().setLLM({ ...buildModelSelectionPatch(preferred), max_tokens: 4096, temperature: 0.4 });
  });

  it('uses the pick in the tour notebook without saving it as the default', () => {
    const { complete } = renderStep();
    pickInPicker(picked);

    expect(complete).toHaveBeenCalledTimes(1);
    expect(useLLM.getState()).toMatchObject({ model: picked.id, hasExplicitSessionModelSelection: true });
    expectDefault((persisted() as { state: unknown }).state);
  });

  it('restores the default for new chats once the walk is over, whether it was finished, skipped or left', () => {
    const { unmount } = renderStep();
    pickInPicker(picked);
    unmount(); // Done, Skip and Leave all end the step this way.
    leaveNotebook();

    expectDefault(useLLM.getState());
  });

  it('keeps the default when the walk is abandoned by a reload', async () => {
    renderStep();
    pickInPicker(picked);
    await reload();

    expectDefault(useLLM.getState());
  });

  it('keeps the default when a left walk resumes in its notebook and the user picks again', () => {
    const first = renderStep();
    pickInPicker(picked);
    first.unmount();
    leaveNotebook();

    enterNotebookPinnedTo(picked.id);
    renderStep();
    pickInPicker(pinned);
    leaveNotebook();

    expectDefault(useLLM.getState());
  });

  it('keeps the default when the notebook was already pinned to another model', () => {
    enterNotebookPinnedTo(pinned.id);
    renderStep();
    pickInPicker(picked);
    leaveNotebook();

    expectDefault(useLLM.getState());
  });

  it('keeps the default across an image pick that does not count, followed by a text pick', () => {
    const { complete } = renderStep();
    pickInPicker(model(ImageModels.GPT_IMAGE_1, 'image'));
    expect(complete).not.toHaveBeenCalled();
    pickInPicker(picked);
    expect(complete).toHaveBeenCalledTimes(1);
    leaveNotebook();

    expectDefault(useLLM.getState());
  });

  it('leaves a pick made after the step as the ordinary picker behavior', () => {
    const { unmount } = renderStep();
    unmount();
    pickInPicker(picked);
    leaveNotebook();

    expect(useLLM.getState()).toMatchObject({ model: picked.id, lastUsedTextModel: picked.id });
  });
});
