import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelInfo, ModelName } from '@bike4mind/common';
import { ModelBackend } from '@bike4mind/common';
import { AdminTab } from '@client/app/components/admin/adminSidebarConfig';
// The real store, not a stub: it must stay reachable from ModelSelection without
// dragging in AdminPage (the import cycle this module split exists to prevent).
import { useAdminModal } from '@client/app/components/admin/useAdminModal';
import { getThemeConfig } from '@client/app/utils/themes';
import { getModelProviderLabel } from './fallbackProviderLabel';
import ModelSelection, {
  BACKEND_PRIORITY,
  getModelBackend,
  SELF_HOSTED_BACKEND,
  sortBackendsByPriority,
} from './ModelSelection';

const { setLLM } = vi.hoisted(() => ({ setLLM: vi.fn() }));
const admin = vi.hoisted(() => ({ isAdmin: false, navigate: vi.fn() }));
// Text models appended to the accessible list per test; reset in afterEach below.
const extraTextModels = vi.hoisted(() => [] as ModelInfo[]);
const favoriteModelIds = vi.hoisted(() => new Set<string>());
// Paid-only models served in /api/models' lockedModels; reset in the locked-models describe.
const locked = vi.hoisted(() => ({
  models: [] as ModelInfo[],
  billingEnabled: true,
  openView: vi.fn(),
  noAccessibleModels: false,
}));
const adminSettings = vi.hoisted(() => ({
  recommendedModelIds: [] as string[],
  DefaultAPIModel: undefined as string | undefined,
}));

const textModel = {
  id: 'gpt-text-model',
  name: 'GPT Text Model',
  description: 'Text model',
  type: 'text',
  contextWindow: 128000,
  max_tokens: 4096,
} as ModelInfo;

const imageModel = {
  id: 'gpt-image-model',
  name: 'GPT Image Model',
  description: 'Image model',
  type: 'image',
  contextWindow: 128000,
  max_tokens: 4096,
} as ModelInfo;

vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ isLoading: false, error: null }),
  useLockedModels: () => ({ data: locked.models }),
}));

vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) => (key === 'enforceCredits' ? locked.billingEnabled : undefined),
}));

vi.mock('@client/app/components/subscription/BillingDeepLinkModals', () => ({
  useBillingView: () => ({ openView: locked.openView }),
}));

vi.mock('@client/app/hooks/useAccessibleModels', () => ({
  useAccessibleModels: () => ({
    accessibleModels: locked.noAccessibleModels ? [] : [textModel, imageModel, ...extraTextModels],
    accessibleTextModels: locked.noAccessibleModels ? [] : [textModel, ...extraTextModels],
    accessibleImageModels: locked.noAccessibleModels ? [] : [imageModel],
    accessibleVideoModels: [],
    lockedModels: locked.models,
    isLoading: false,
  }),
}));

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (state: { setLLM: typeof setLLM }) => unknown) => selector({ setLLM }),
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (state: { isAdmin: boolean; currentUser: { id: string } }) => unknown) =>
    selector({ isAdmin: admin.isAdmin, currentUser: { id: 'buyer' } }),
}));

vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettings: () => ({
    getSetting: (key: string, fallback = '') =>
      key === 'DefaultAPIModel' ? (adminSettings.DefaultAPIModel ?? fallback) : fallback,
    getSettingObject: (key: string, fallback: unknown) =>
      key === 'recommendedModelIds' ? adminSettings.recommendedModelIds : fallback,
  }),
}));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => admin.navigate }));

vi.mock('@client/app/hooks/data/useModelStats', () => ({
  useModelStats: () => ({ data: { popularity: {}, avgResponseTime: {} }, isLoading: false }),
}));

vi.mock('@client/app/hooks/useFavoriteModels', () => ({
  useFavoriteModels: () => ({
    favoriteModelIds,
    isFavorite: (id: string) => favoriteModelIds.has(id),
    toggleFavorite: vi.fn(),
  }),
}));

vi.mock('@client/app/utils/modelRanking', () => ({
  sortModelsForPicker: (models: ModelInfo[]) => models,
}));

vi.mock('@client/app/utils/commands', () => ({
  isImageModel: (model: string) => model.includes('image'),
}));

vi.mock('@client/app/utils/aiSettingsUtils', () => ({
  getModelPriceTier: () => ({ tier: 'Low', variant: 'green' }),
  isOpenAIModel: (name: string) => name.toLowerCase().includes('gpt'),
  getModelSpeedVariant: () => 'green',
  getModelSpeedTooltip: () => '',
  getModelSpeedFromStats: () => null,
  getPriceTierTooltip: () => '',
  isNewModel: () => false,
}));

vi.mock('./AISettings/MetaDataChips', () => ({
  default: ({ label }: { label: string }) => <span>{label}</span>,
}));

// The app theme, not Joy's default: ModelSelection reads custom palette tokens
// (notebooklist.*) that only exist here.
const appTheme = extendTheme({ ...getThemeConfig() });

type SelectionProps = {
  model?: string;
  setModel?: (model: ModelName) => void;
  onSelectionComplete?: () => void;
  onSettingsClick?: (model: ModelInfo) => void;
  imageModel?: boolean;
  showAllModels?: boolean;
  modelFilter?: 'all' | 'text' | 'image' | 'video';
  isModelSelectable?: (model: ModelInfo) => boolean;
  hideManageModels?: boolean;
  upgradeSessionId?: string | null;
};

const selectionTree = (props: SelectionProps) => (
  <CssVarsProvider theme={appTheme}>
    <ModelSelection
      model={props.model ?? textModel.id}
      setModel={props.setModel ?? vi.fn()}
      onSelectionComplete={props.onSelectionComplete}
      imageModel={props.imageModel ?? false}
      showAllModels={props.showAllModels ?? true}
      modelFilter={props.modelFilter ?? 'all'}
      onSettingsClick={props.onSettingsClick}
      isModelSelectable={props.isModelSelectable}
      hideManageModels={props.hideManageModels}
      upgradeSessionId={props.upgradeSessionId}
    />
  </CssVarsProvider>
);

const renderSelection = (props: SelectionProps) => render(selectionTree(props));

describe('ModelSelection apply behavior', () => {
  beforeEach(() => {
    setLLM.mockClear();
  });

  // lastUsedTextModel / lastUsedImageModel now ride along in buildModelSelectionPatch, which the
  // setModel callback applies - covered in utils/__tests__/aiSettingsUtils.test.ts.
  it.each([
    ['text', textModel],
    ['image', imageModel],
  ] as const)('applies a %s model and completes the selection when its card is clicked', (_, model) => {
    const setModel = vi.fn();
    const onSelectionComplete = vi.fn();
    renderSelection({ setModel, onSelectionComplete });

    fireEvent.click(screen.getByTestId(`model-card-${model.id}`));

    expect(setModel).toHaveBeenCalledWith(model.id);
    expect(onSelectionComplete).toHaveBeenCalledOnce();
  });

  // The gear is a preview: it opens the per-model settings screen WITHOUT switching the session's
  // model, so the "Use this model" button on that screen is the only thing that commits. Selecting
  // here would make that button permanently read "Current model".
  it('opens View more without selecting the model or completing the selection', () => {
    const setModel = vi.fn();
    const onSelectionComplete = vi.fn();
    const onSettingsClick = vi.fn();
    renderSelection({ setModel, onSelectionComplete, onSettingsClick });

    fireEvent.click(screen.getByTestId(`model-view-more-${imageModel.id}`));

    expect(onSettingsClick).toHaveBeenCalledWith(imageModel);
    expect(setModel).not.toHaveBeenCalled();
    expect(onSelectionComplete).not.toHaveBeenCalled();
  });
});

describe('ModelSelection view mode', () => {
  it('defaults to list view and toggles to grid and back', () => {
    renderSelection({});

    const toggle = screen.getByTestId('model-view-mode-toggle');
    const card = () => screen.getByTestId(`model-card-${textModel.id}`);

    expect(card()).toHaveAttribute('data-view-mode', 'list');
    // The description is dropped in list view.
    expect(screen.queryByText(textModel.description)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(card()).toHaveAttribute('data-view-mode', 'grid');
    expect(screen.getByText(textModel.description)).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(card()).toHaveAttribute('data-view-mode', 'list');
  });
});

describe('ModelSelection context summary', () => {
  it('shows the context window for text models only, with an explanatory tooltip', async () => {
    renderSelection({});

    // Both fixtures declare contextWindow: 128000, so exactly one "128K" proves the image
    // model's placeholder value is suppressed rather than both being rendered.
    expect(screen.getAllByText('128K')).toHaveLength(1);
    expect(screen.getByTestId(`model-card-${textModel.id}`)).toHaveTextContent('128K');
    expect(screen.getByTestId(`model-card-${imageModel.id}`)).not.toHaveTextContent('128K');

    // The number is unlabelled, so the tooltip is the only thing that explains it.
    fireEvent.mouseOver(screen.getByText('128K'));
    expect(await screen.findByText('128,000 token context window')).toBeInTheDocument();
  });
});

describe('ModelSelection admin quick link', () => {
  beforeEach(() => {
    admin.isAdmin = false;
    admin.navigate.mockClear();
    useAdminModal.setState({ activeTab: AdminTab.Users });
  });

  it('stays hidden for a non-admin user', () => {
    renderSelection({});

    expect(screen.queryByTestId('model-selection-manage-models-btn')).not.toBeInTheDocument();
  });

  it('sends an admin to the Models tab and closes the picker first', () => {
    admin.isAdmin = true;
    const onSelectionComplete = vi.fn();
    renderSelection({ onSelectionComplete });

    fireEvent.click(screen.getByTestId('model-selection-manage-models-btn'));

    expect(useAdminModal.getState().activeTab).toBe(AdminTab.Models);
    expect(onSelectionComplete).toHaveBeenCalledOnce();
    expect(admin.navigate).toHaveBeenCalledWith({ to: '/admin', search: { tab: 'models' } });
  });

  it('is absent for an admin when hideManageModels is set, present otherwise', () => {
    admin.isAdmin = true;
    const { unmount } = renderSelection({ hideManageModels: true });
    expect(screen.queryByLabelText('Manage models')).not.toBeInTheDocument();
    unmount();

    renderSelection({});
    expect(screen.getByLabelText('Manage models')).toBeInTheDocument();
  });
});

describe('getModelBackend self-hosted grouping', () => {
  const savedSelfHost = process.env.B4M_SELF_HOST;
  afterEach(() => {
    if (savedSelfHost === undefined) delete process.env.B4M_SELF_HOST;
    else process.env.B4M_SELF_HOST = savedSelfHost;
  });

  const makeModel = (over: Partial<ModelInfo>): ModelInfo =>
    ({ id: 'x', name: 'X', description: '', type: 'image', contextWindow: 1, max_tokens: 1, ...over }) as ModelInfo;

  it('groups a local image model under "Local / Self-Hosted" (not "Other") in self-host', () => {
    process.env.B4M_SELF_HOST = 'true';
    const model = makeModel({
      id: 'local-image/v1-5-pruned-emaonly',
      name: 'v1-5-pruned-emaonly',
      backend: ModelBackend.LocalImage,
    });
    expect(getModelBackend(model)).toBe(SELF_HOSTED_BACKEND);
  });

  it('groups a local Ollama text model under the same heading in self-host', () => {
    process.env.B4M_SELF_HOST = 'true';
    const model = makeModel({
      id: 'qwen2.5-coder:7b',
      name: 'qwen2.5-coder:7b',
      backend: ModelBackend.Ollama,
      type: 'text',
    });
    expect(getModelBackend(model)).toBe(SELF_HOSTED_BACKEND);
  });

  it('does not force the heading outside self-host (falls through to name-based grouping)', () => {
    delete process.env.B4M_SELF_HOST;
    const model = makeModel({ id: 'local-image/foo', name: 'foo', backend: ModelBackend.LocalImage });
    expect(getModelBackend(model)).toBe('Other');
  });
});

describe('getModelBackend DeepSeek and Moonshot grouping', () => {
  const makeModel = (over: Partial<ModelInfo>): ModelInfo =>
    ({ id: 'x', name: 'X', description: '', type: 'text', contextWindow: 1, max_tokens: 1, ...over }) as ModelInfo;

  it.each([
    ['deepseek-flash', 'DeepSeek Flash', ModelBackend.DeepSeek],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro', ModelBackend.DeepSeek],
    ['us.deepseek.r1-v1:0', 'DeepSeek R1', ModelBackend.Bedrock],
    ['deepseek.v3-v1:0', 'DeepSeek v3.1', ModelBackend.Bedrock],
  ] as const)('groups DeepSeek id %s under "DeepSeek"', (id, name, backend) => {
    expect(getModelBackend(makeModel({ id, name, backend }))).toBe('DeepSeek');
  });

  it('does not swallow the Ollama-hosted deepseek-r1:latest into "DeepSeek"', () => {
    const model = makeModel({ id: 'deepseek-r1:latest', name: 'deepseek-r1:latest', backend: ModelBackend.Ollama });
    expect(getModelBackend(model)).toBe('Other');
  });

  it('still routes the Ollama-hosted deepseek-r1:latest to the self-hosted section', () => {
    const savedSelfHost = process.env.B4M_SELF_HOST;
    process.env.B4M_SELF_HOST = 'true';
    try {
      const model = makeModel({ id: 'deepseek-r1:latest', name: 'deepseek-r1:latest', backend: ModelBackend.Ollama });
      expect(getModelBackend(model)).toBe(SELF_HOSTED_BACKEND);
    } finally {
      if (savedSelfHost === undefined) delete process.env.B4M_SELF_HOST;
      else process.env.B4M_SELF_HOST = savedSelfHost;
    }
  });

  it.each([
    ['kimi-k3', 'Kimi K3'],
    ['kimi-k2.7-code', 'Kimi K2.7 Code'],
    ['kimi-k2.7-code-highspeed', 'Kimi K2.7 Code Highspeed'],
    ['kimi-k2.6', 'Kimi K2.6'],
    ['moonshotai.kimi-k2.5', 'Kimi K2.5'],
    ['moonshot.kimi-k2-thinking', 'Kimi K2 Thinking'],
  ] as const)('groups Moonshot id %s under "Moonshot"', (id, name) => {
    expect(getModelBackend(makeModel({ id, name }))).toBe('Moonshot');
  });
});

describe('BACKEND_PRIORITY section order', () => {
  it('sorts known backends in the intended order, with the rest alphabetical after', () => {
    const shuffled = [
      'Cohere',
      'Mistral',
      'DeepSeek',
      'Zephyr',
      'Moonshot',
      'xAI',
      SELF_HOSTED_BACKEND,
      'Anthropic',
      'OpenAI',
      'Google',
      'Meta',
      'Black Forest Labs',
    ];

    expect(sortBackendsByPriority(shuffled)).toEqual([
      SELF_HOSTED_BACKEND,
      'OpenAI',
      'Anthropic',
      'Google',
      'Meta',
      'xAI',
      'DeepSeek',
      'Moonshot',
      'Mistral',
      'Black Forest Labs',
      'Cohere',
      'Zephyr',
    ]);
  });
});

/**
 * getModelBackend (picker section, by maker) and getModelProviderLabel (fallback
 * tooltip, by hosting path) are two id-sniffing classifiers with deliberately
 * different rules: Bedrock Claude is "Anthropic" in the picker but "Bedrock" in the
 * tooltip, which is the distinction the tooltip exists to draw. What must not
 * happen is a provider landing in one and not the other, so every ModelBackend
 * needs a representative here. Checked at runtime: client tests are outside tsc.
 */
describe('provider classifiers cover every backend', () => {
  // section null = never grouped by maker (speech-to-text, embeddings, and
  // self-host-only images, covered by the self-hosted grouping tests above).
  // label null = not a chat model, so never in a text fallback.
  const REPRESENTATIVE: Record<
    ModelBackend,
    { id: string; name: string; section: string | null; label: string | null }
  > = {
    [ModelBackend.OpenAI]: { id: 'gpt-5', name: 'GPT-5', section: 'OpenAI', label: 'OpenAI' },
    [ModelBackend.Anthropic]: {
      id: 'claude-sonnet-5',
      name: 'Claude Sonnet 5',
      section: 'Anthropic',
      label: 'Anthropic direct',
    },
    [ModelBackend.Bedrock]: {
      id: 'us.anthropic.claude-sonnet-5',
      name: 'Claude Sonnet 5',
      section: 'Anthropic',
      label: 'Bedrock',
    },
    [ModelBackend.Gemini]: { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', section: 'Google', label: 'Google' },
    [ModelBackend.XAI]: { id: 'grok-4', name: 'Grok 4', section: 'xAI', label: 'xAI' },
    [ModelBackend.Kimi]: { id: 'kimi-k3', name: 'Kimi K3', section: 'Moonshot', label: 'Moonshot direct' },
    [ModelBackend.DeepSeek]: { id: 'deepseek-flash', name: 'DeepSeek Flash', section: 'DeepSeek', label: 'DeepSeek' },
    [ModelBackend.SubQ]: { id: 'subq-savant-1.5', name: 'SubQ Savant 1.5', section: 'SubQ', label: 'SubQ' },
    [ModelBackend.Ollama]: { id: 'llama3.3', name: 'llama3.3', section: 'Meta', label: 'Ollama' },
    [ModelBackend.OpenAICompatible]: { id: 'my-model', name: 'my-model', section: null, label: null },
    [ModelBackend.BFL]: { id: 'flux-pro-1.1', name: 'FLUX 1.1 [pro]', section: 'Black Forest Labs', label: null },
    [ModelBackend.AWS]: { id: 'aws-transcribe', name: 'Amazon Transcribe', section: null, label: null },
    [ModelBackend.VoyageAI]: { id: 'voyage-3', name: 'Voyage 3', section: null, label: null },
    [ModelBackend.LocalImage]: { id: 'local-image/sd15', name: 'sd15', section: null, label: null },
  };
  const makeModel = (backend: ModelBackend): ModelInfo =>
    ({ ...REPRESENTATIVE[backend], backend, description: '', type: 'text' }) as unknown as ModelInfo;
  const PICKER_BACKENDS = Object.values(ModelBackend).filter(b => REPRESENTATIVE[b]?.section);

  it.each(Object.values(ModelBackend))('%s has a representative model', backend => {
    expect(REPRESENTATIVE).toHaveProperty(backend);
  });

  it.each(PICKER_BACKENDS)('%s groups under its expected, ordered picker section', backend => {
    const section = getModelBackend(makeModel(backend));
    expect(section).toBe(REPRESENTATIVE[backend].section);
    expect(BACKEND_PRIORITY).toContain(section);
  });

  it.each(Object.values(ModelBackend))('%s gets the expected fallback tooltip label', backend => {
    expect(getModelProviderLabel(REPRESENTATIVE[backend].id, backend)).toBe(REPRESENTATIVE[backend].label ?? undefined);
  });
});

describe('ModelSelection isModelSelectable', () => {
  afterEach(() => {
    adminSettings.recommendedModelIds = [];
    locked.models = [];
  });

  it('hides a rejected model, including from a pinned section, and keeps the rest', () => {
    adminSettings.recommendedModelIds = [textModel.id];
    renderSelection({ isModelSelectable: m => m.id !== textModel.id });

    expect(screen.queryByTestId(`model-card-${textModel.id}`)).toBeNull();
    expect(screen.getByTestId(`model-card-${imageModel.id}`)).toBeInTheDocument();
  });

  it('hides a rejected locked model', () => {
    locked.models = [{ id: 'paid-text-model', name: 'Paid', type: 'text', access: { locked: true } } as ModelInfo];
    renderSelection({ isModelSelectable: m => m.id !== 'paid-text-model' });

    expect(screen.queryByTestId('locked-model-row-paid-text-model')).toBeNull();
  });
});

describe('ModelSelection recommended group', () => {
  afterEach(() => {
    adminSettings.recommendedModelIds = [];
    adminSettings.DefaultAPIModel = undefined;
  });

  it('recommends the admin-set default model when the list is empty', () => {
    adminSettings.DefaultAPIModel = imageModel.id;
    renderSelection({});
    const cards = within(screen.getByTestId('recommended-section')).getAllByTestId(/^model-card-/);
    expect(cards.map(c => c.getAttribute('data-testid'))).toEqual([`model-card-${imageModel.id}`]);
  });

  it('renders no Recommended group when the list is empty and the compiled default is not available', () => {
    renderSelection({});
    expect(screen.queryByTestId('recommended-section')).not.toBeInTheDocument();
  });

  it('pins configured models above the full list and keeps them in the full list', () => {
    adminSettings.recommendedModelIds = [textModel.id];
    renderSelection({});
    const section = screen.getByTestId('recommended-section');
    expect(section).toHaveTextContent('Recommended');
    expect(section).toHaveTextContent(textModel.name);
    expect(screen.getAllByTestId(`model-card-${textModel.id}`).length).toBeGreaterThan(1);
  });

  it('keeps the configured order, not the provider sort, and shows a repeated id once', () => {
    adminSettings.recommendedModelIds = [imageModel.id, textModel.id, imageModel.id];
    renderSelection({});
    const cards = within(screen.getByTestId('recommended-section')).getAllByTestId(/^model-card-/);
    expect(cards.map(c => c.getAttribute('data-testid'))).toEqual([
      `model-card-${imageModel.id}`,
      `model-card-${textModel.id}`,
    ]);
  });

  it('skips ids that are unknown or inaccessible', () => {
    adminSettings.recommendedModelIds = ['no-such-model'];
    renderSelection({});
    expect(screen.queryByTestId('recommended-section')).not.toBeInTheDocument();
  });
});

describe('ModelSelection duplicate and unavailable rows', () => {
  afterEach(() => {
    extraTextModels.length = 0;
    favoriteModelIds.clear();
    adminSettings.recommendedModelIds = [];
  });

  it('shows a Bedrock model once and hides its unavailable foundation-id twin', () => {
    extraTextModels.push(
      {
        ...textModel,
        id: 'global.anthropic.claude-opus-5-5',
        name: 'Claude Opus 5.5',
        backend: ModelBackend.Bedrock,
      } as ModelInfo,
      {
        ...textModel,
        id: 'anthropic.claude-opus-5-5',
        name: 'Claude Opus 5.5',
        backend: ModelBackend.Bedrock,
        disabled: true,
      } as ModelInfo
    );
    renderSelection({});

    expect(screen.getByTestId('model-card-global.anthropic.claude-opus-5-5')).toBeInTheDocument();
    expect(screen.queryByTestId('model-card-anthropic.claude-opus-5-5')).not.toBeInTheDocument();
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
  });

  it('hides disabled favorites and recommendations when they are not active', () => {
    const unavailableId = 'anthropic.claude-opus-5-5';
    extraTextModels.push({ ...textModel, id: unavailableId, backend: ModelBackend.Bedrock, disabled: true });
    favoriteModelIds.add(unavailableId);
    adminSettings.recommendedModelIds = [unavailableId];
    renderSelection({});

    expect(screen.queryByTestId(`model-card-${unavailableId}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId('recommended-section')).not.toBeInTheDocument();
  });

  it('shows an unavailable active model and its enabled profile twin', () => {
    const activeId = 'anthropic.claude-opus-5-5';
    const enabledId = 'global.anthropic.claude-opus-5-5';
    extraTextModels.push(
      { ...textModel, id: activeId, backend: ModelBackend.Bedrock, disabled: true },
      { ...textModel, id: enabledId, backend: ModelBackend.Bedrock }
    );
    renderSelection({ model: activeId });

    expect(screen.getByTestId(`model-card-${activeId}`)).toHaveAttribute('data-disabled');
    expect(screen.getByTestId(`model-card-${enabledId}`)).toBeInTheDocument();
  });

  it('keeps pinned twin ids in their sections when the active alias wins the provider row', () => {
    const activeId = 'gpt-4.1';
    const pinnedId = 'gpt-4.1-2025-04-14';
    extraTextModels.push(
      { ...textModel, id: activeId, backend: ModelBackend.OpenAI },
      { ...textModel, id: pinnedId, backend: ModelBackend.OpenAI }
    );
    favoriteModelIds.add(pinnedId);
    adminSettings.recommendedModelIds = [pinnedId];
    renderSelection({ model: activeId });

    expect(within(screen.getByTestId('recommended-section')).getByTestId(`model-card-${pinnedId}`)).toBeInTheDocument();
    expect(within(screen.getByTestId('favorites-section')).getByTestId(`model-card-${pinnedId}`)).toBeInTheDocument();
  });

  it('keeps a Favorites card mounted and focused when selecting it flips the provider-row winner', () => {
    const aliasId = 'gpt-4.1';
    const pinnedId = 'gpt-4.1-2025-04-14';
    const laterFavoriteId = 'gpt-later-favorite';
    extraTextModels.push(
      { ...textModel, id: aliasId, backend: ModelBackend.OpenAI },
      { ...textModel, id: pinnedId, backend: ModelBackend.OpenAI },
      { ...textModel, id: laterFavoriteId, backend: ModelBackend.OpenAI }
    );
    favoriteModelIds.add(pinnedId);
    favoriteModelIds.add(laterFavoriteId);
    const { rerender } = renderSelection({ model: aliasId });

    const favorites = screen.getByTestId('favorites-section');
    const selectButton = within(favorites).getByTestId(`model-select-btn-${pinnedId}`);
    selectButton.focus();
    expect(selectButton).toHaveFocus();

    rerender(selectionTree({ model: pinnedId }));

    const afterSelect = within(screen.getByTestId('favorites-section')).getByTestId(`model-select-btn-${pinnedId}`);
    expect(afterSelect).toBe(selectButton);
    expect(afterSelect).toHaveFocus();
    expect(afterSelect).toHaveAttribute('aria-pressed', 'true');
  });

  describe('search over pinned twins', () => {
    const aliasId = 'gpt-4.1';
    const pinnedId = 'gpt-4.1-2025-04-14';
    const searchFor = async (term: string) => {
      fireEvent.change(screen.getByTestId('model-search-input').querySelector('input') as HTMLInputElement, {
        target: { value: term },
      });
      await waitFor(() => expect(screen.getByTestId('model-search-input').querySelector('input')).toHaveValue(term));
    };

    beforeEach(() => {
      extraTextModels.push(
        { ...textModel, id: aliasId, name: 'Alpha Active', description: '', backend: ModelBackend.OpenAI },
        { ...textModel, id: pinnedId, name: 'Beta Pinned', description: '', backend: ModelBackend.OpenAI }
      );
      favoriteModelIds.add(pinnedId);
    });

    it('leaves a pinned twin out of Favorites when the search matches only the active winner', async () => {
      renderSelection({ model: aliasId });
      expect(within(screen.getByTestId('favorites-section')).getByTestId(`model-card-${pinnedId}`)).toBeInTheDocument();

      await searchFor('alpha');

      await waitFor(() => expect(screen.queryByTestId(`model-card-${pinnedId}`)).not.toBeInTheDocument());
      expect(screen.queryByTestId('favorites-section')).not.toBeInTheDocument();
      expect(screen.getByTestId(`model-card-${aliasId}`)).toBeInTheDocument();
    });

    it('still lists a pinned twin in Favorites when the search matches only that twin', async () => {
      renderSelection({ model: aliasId });

      await searchFor('beta');

      await waitFor(() => expect(screen.queryByTestId(`model-card-${aliasId}`)).not.toBeInTheDocument());
      const favorites = screen.getByTestId('favorites-section');
      expect(within(favorites).getByTestId(`model-card-${pinnedId}`)).toBeInTheDocument();
      expect(screen.queryByTestId('model-selection-no-results')).not.toBeInTheDocument();
    });
  });

  describe('search whitespace', () => {
    const searchFor = (term: string) =>
      fireEvent.change(screen.getByTestId('model-search-input').querySelector('input') as HTMLInputElement, {
        target: { value: term },
      });

    beforeEach(() => {
      extraTextModels.push(
        { ...textModel, id: 'ws-sonnet', name: 'Claude Sonnet Test', description: '', backend: ModelBackend.OpenAI },
        { ...textModel, id: 'ws-haiku', name: 'Claude Haiku Test', description: '', backend: ModelBackend.OpenAI }
      );
    });

    it('treats a spaces-only query as no search', () => {
      vi.useFakeTimers();
      try {
        renderSelection({});

        searchFor('   ');
        act(() => {
          vi.advanceTimersByTime(600);
        });

        expect(screen.queryByTestId('model-selection-no-results')).not.toBeInTheDocument();
        expect(screen.getByTestId('model-card-ws-sonnet')).toBeInTheDocument();
        expect(screen.getByTestId('model-card-ws-haiku')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the raw typed value in the input while matching the trimmed query', async () => {
      renderSelection({});

      searchFor('  haiku  ');

      await waitFor(() => expect(screen.queryByTestId('model-card-ws-sonnet')).not.toBeInTheDocument());
      expect(screen.getByTestId('model-card-ws-haiku')).toBeInTheDocument();
      expect(screen.getByTestId('model-search-input').querySelector('input')).toHaveValue('  haiku  ');
    });

    it('matches a padded query like the trimmed one', async () => {
      renderSelection({});

      searchFor('  haiku  ');

      await waitFor(() => expect(screen.queryByTestId('model-card-ws-sonnet')).not.toBeInTheDocument());
      expect(screen.getByTestId('model-card-ws-haiku')).toBeInTheDocument();
      expect(screen.queryByTestId('model-selection-no-results')).not.toBeInTheDocument();
    });

    it('collapses repeated inner spaces', async () => {
      renderSelection({});

      searchFor('claude  sonnet');

      await waitFor(() => expect(screen.queryByTestId('model-card-ws-haiku')).not.toBeInTheDocument());
      expect(screen.getByTestId('model-card-ws-sonnet')).toBeInTheDocument();
    });

    it('echoes the normalized query in the no-results message', async () => {
      renderSelection({});

      searchFor('  zzqq   nomatch ');

      expect(await screen.findByTestId('model-selection-no-results')).toHaveTextContent(
        'No models found for "zzqq nomatch"'
      );
    });
  });

  it('keeps the unavailable active model unselectable by click and by keyboard target', () => {
    const activeId = 'anthropic.claude-opus-5-5';
    extraTextModels.push({ ...textModel, id: activeId, backend: ModelBackend.Bedrock, disabled: true });
    const setModel = vi.fn();
    const onSelectionComplete = vi.fn();
    renderSelection({ model: activeId, setModel, onSelectionComplete });

    expect(screen.getByTestId(`model-select-btn-${activeId}`)).toBeDisabled();
    fireEvent.click(screen.getByTestId(`model-card-${activeId}`));
    fireEvent.click(screen.getByTestId(`model-select-btn-${activeId}`));

    expect(setModel).not.toHaveBeenCalled();
    expect(onSelectionComplete).not.toHaveBeenCalled();
  });
});

describe('ModelSelection direct and Bedrock routes', () => {
  afterEach(() => {
    extraTextModels.length = 0;
  });

  const directHaiku = {
    ...textModel,
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    backend: ModelBackend.Anthropic,
  } as ModelInfo;
  const bedrockHaiku = {
    ...textModel,
    id: 'global.anthropic.claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    backend: ModelBackend.Bedrock,
  } as ModelInfo;

  it('lists the Bedrock route under its own labelled heading, after the direct row', () => {
    extraTextModels.push(bedrockHaiku, directHaiku);
    renderSelection({});

    const bedrockSection = screen.getByTestId('bedrock-route-section-Anthropic-text');
    expect(within(bedrockSection).getByText('Via AWS Bedrock')).toBeInTheDocument();
    expect(within(bedrockSection).getByTestId(`model-card-${bedrockHaiku.id}`)).toBeInTheDocument();
    expect(within(bedrockSection).queryByTestId(`model-card-${directHaiku.id}`)).not.toBeInTheDocument();

    const directCard = screen.getByTestId(`model-card-${directHaiku.id}`);
    expect(directCard.compareDocumentPosition(bedrockSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The catch-all "Other" group mixes makers, so the explanation must not name the group or claim
  // the Bedrock rows are copies of the direct ones above them.
  it('explains the Bedrock heading without naming the group', async () => {
    extraTextModels.push(
      { ...textModel, id: 'remote-mistral', name: 'Remote Mistral', backend: ModelBackend.Ollama } as ModelInfo,
      {
        ...textModel,
        id: 'mistral.mistral-large-2407-v1:0',
        name: 'Mistral Large',
        backend: ModelBackend.Bedrock,
      } as ModelInfo
    );
    renderSelection({});
    // "Other" starts collapsed; a search expands every group.
    fireEvent.change(screen.getByTestId('model-search-input').querySelector('input') as HTMLInputElement, {
      target: { value: 'mistral' },
    });

    const bedrockSection = await screen.findByTestId('bedrock-route-section-Other-text');
    expect(
      within(bedrockSection).getByText("Served through AWS Bedrock instead of the provider's own API.")
    ).toBeInTheDocument();
    expect(within(bedrockSection).queryByText(/Other's/)).not.toBeInTheDocument();
  });

  it('adds no route heading when a maker is served by one route only', () => {
    extraTextModels.push(bedrockHaiku);
    renderSelection({});

    expect(screen.getByTestId(`model-card-${bedrockHaiku.id}`)).toBeInTheDocument();
    expect(screen.queryByText('Via AWS Bedrock')).not.toBeInTheDocument();
  });
});

describe('ModelSelection keyboard access', () => {
  afterEach(() => {
    extraTextModels.length = 0;
  });

  it.each(['{Enter}', ' '])('selects a model with %s on its focusable button', async key => {
    const user = userEvent.setup();
    const setModel = vi.fn();
    const onSelectionComplete = vi.fn();
    renderSelection({ setModel, onSelectionComplete });

    const selectButton = screen.getByTestId(`model-select-btn-${imageModel.id}`);
    expect(selectButton.tagName).toBe('BUTTON');
    expect(selectButton).toHaveAccessibleName(imageModel.name);
    expect(screen.getByTestId(`model-select-btn-${textModel.id}`)).toHaveAttribute('aria-pressed', 'true');

    selectButton.focus();
    await user.keyboard(key);

    expect(setModel).toHaveBeenCalledWith(imageModel.id);
    expect(onSelectionComplete).toHaveBeenCalledOnce();
  });

  it('names the star and settings buttons after their model', () => {
    renderSelection({ onSettingsClick: vi.fn() });

    expect(screen.getByTestId(`favorite-toggle-${textModel.id}`)).toHaveAccessibleName(
      `Add ${textModel.name} to favorites`
    );
    expect(screen.getByTestId(`model-view-more-${textModel.id}`)).toHaveAccessibleName(
      `View ${textModel.name} details and settings`
    );
  });
});

describe('ModelSelection older models', () => {
  const olderModel = {
    ...textModel,
    id: 'gpt-older',
    name: 'GPT Previous generation',
    isSuperseded: true,
  } as ModelInfo;

  beforeEach(() => {
    extraTextModels.push(olderModel);
  });

  afterEach(() => {
    extraTextModels.length = 0;
    favoriteModelIds.clear();
    adminSettings.recommendedModelIds = [];
  });

  it('folds explicitly superseded models and keeps current models above the group', () => {
    const setModel = vi.fn();
    renderSelection({ setModel });
    const section = screen.getByTestId('older-models-section-OpenAI');
    const toggle = screen.getByTestId('older-models-toggle-OpenAI');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`model-card-${olderModel.id}`)).not.toBeInTheDocument();
    expect(
      screen.getByTestId(`model-card-${textModel.id}`).compareDocumentPosition(section) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId(`model-card-${olderModel.id}`));
    expect(setModel).toHaveBeenCalledWith(olderModel.id);
    fireEvent.click(toggle);
    expect(screen.queryByTestId(`model-card-${olderModel.id}`)).not.toBeInTheDocument();
  });

  it('shows an older selection without expanding its group', () => {
    renderSelection({ model: olderModel.id });
    expect(screen.getByTestId('older-models-toggle-OpenAI')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId(`model-card-${olderModel.id}`)).toBeInTheDocument();
  });

  it.each([false, true])(
    'preserves saved older-group expansion (%s) when its toggle is clicked during search',
    async initiallyExpanded => {
      renderSelection({});
      const toggle = screen.getByTestId('older-models-toggle-OpenAI');
      if (initiallyExpanded) fireEvent.click(toggle);
      const input = screen.getByTestId('model-search-input').querySelector('input') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Previous generation' } });
      await waitFor(() => expect(screen.queryByTestId(`model-card-${textModel.id}`)).not.toBeInTheDocument());
      expect(screen.getByTestId(`model-card-${olderModel.id}`)).toBeInTheDocument();
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(toggle);

      fireEvent.change(input, { target: { value: '' } });
      await waitFor(() => expect(screen.getByTestId(`model-card-${textModel.id}`)).toBeInTheDocument());
      expect(toggle).toHaveAttribute('aria-expanded', String(initiallyExpanded));
      if (initiallyExpanded) expect(screen.getByTestId(`model-card-${olderModel.id}`)).toBeInTheDocument();
      else expect(screen.queryByTestId(`model-card-${olderModel.id}`)).not.toBeInTheDocument();
    }
  );

  it('keeps pinned older models reachable in Favorites and Recommended', () => {
    favoriteModelIds.add(olderModel.id);
    adminSettings.recommendedModelIds = [olderModel.id];
    renderSelection({});
    expect(
      within(screen.getByTestId('favorites-section')).getByTestId(`model-card-${olderModel.id}`)
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('recommended-section')).getByTestId(`model-card-${olderModel.id}`)
    ).toBeInTheDocument();
    expect(screen.getByTestId('older-models-toggle-OpenAI')).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps older groups independent across providers and preserves Bedrock routing inside them', () => {
    const direct = {
      ...olderModel,
      id: 'claude-older',
      name: 'Claude Previous generation',
      backend: ModelBackend.Anthropic,
    } as ModelInfo;
    const bedrock = { ...direct, id: 'global.anthropic.claude-older', backend: ModelBackend.Bedrock } as ModelInfo;
    extraTextModels.push(direct, bedrock);
    renderSelection({});
    fireEvent.click(screen.getByTestId('older-models-toggle-Anthropic'));
    expect(screen.getByTestId('older-models-toggle-OpenAI')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`model-card-${olderModel.id}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`model-card-${direct.id}`)).toBeInTheDocument();
    expect(
      within(screen.getByTestId('bedrock-route-section-Anthropic-older-text')).getByTestId(`model-card-${bedrock.id}`)
    ).toBeInTheDocument();
  });

  it('retains the deprecation filter even when a model is marked as superseded', () => {
    extraTextModels.push({ ...olderModel, id: 'gpt-expired', deprecationDate: '2020-01-01' } as ModelInfo);
    renderSelection({});
    fireEvent.click(screen.getByTestId('older-models-toggle-OpenAI'));
    expect(screen.queryByTestId('model-card-gpt-expired')).not.toBeInTheDocument();
  });
});

describe('ModelSelection locked (paid-only) models', () => {
  const paidModel = {
    id: 'paid-text-model',
    name: 'Paid Text Model',
    type: 'text',
    contextWindow: 200000,
    max_tokens: 8192,
    access: { locked: true, reason: 'requires_paid_plan' },
  } as ModelInfo;

  beforeEach(() => {
    locked.models = [paidModel];
    locked.billingEnabled = true;
    locked.noAccessibleModels = false;
    locked.openView.mockClear();
  });

  afterEach(() => {
    locked.models = [];
    locked.noAccessibleModels = false;
  });

  it('opens the billing plans from a locked row without selecting the model', () => {
    const setModel = vi.fn();
    const onSelectionComplete = vi.fn();
    renderSelection({ setModel, onSelectionComplete, upgradeSessionId: 'chat-1' });

    const row = screen.getByTestId(`locked-model-row-${paidModel.id}`);
    expect(within(row).getByText('Paid Text Model')).toBeInTheDocument();
    // Not offered as a selectable card anywhere in the picker either.
    expect(screen.queryByTestId(`model-card-${paidModel.id}`)).toBeNull();

    fireEvent.click(within(row).getByRole('button'));

    expect(locked.openView).toHaveBeenCalledWith('plans', {
      upgradeModel: {
        id: paidModel.id,
        name: 'Paid Text Model',
        sessionId: 'chat-1',
        userId: 'buyer',
        at: expect.any(Number),
      },
    });
    expect(onSelectionComplete).toHaveBeenCalledOnce();
    expect(setModel).not.toHaveBeenCalled();
  });

  it('estimates the answers a month Professional buys on a priced locked model', () => {
    locked.models = [{ ...paidModel, pricing: { 200000: { input: 0.000005, output: 0.000025 } } }];
    renderSelection({});

    expect(screen.getByTestId(`locked-model-row-${paidModel.id}-estimate`).textContent).toMatch(
      /^About [\d,]+ answers a month$/
    );
  });

  it('opens the billing plans and closes the picker from the upgrade CTA', () => {
    const setModel = vi.fn();
    const onSelectionComplete = vi.fn();
    renderSelection({ setModel, onSelectionComplete });

    fireEvent.click(screen.getByTestId('locked-models-upgrade-btn'));

    expect(locked.openView).toHaveBeenCalledWith('plans');
    expect(onSelectionComplete).toHaveBeenCalledOnce();
    expect(setModel).not.toHaveBeenCalled();
  });

  it('hides the CTA when billing is off, but still explains the locked rows', () => {
    locked.billingEnabled = false;
    renderSelection({});

    expect(screen.getByTestId('locked-models-section')).toBeInTheDocument();
    expect(screen.queryByTestId('locked-models-upgrade-btn')).toBeNull();
    const row = screen.getByTestId(`locked-model-row-${paidModel.id}`);
    expect(within(row).getByText('(requires a paid plan)')).toBeInTheDocument();
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('renders no locked group when the caller has no locked models', () => {
    locked.models = [];
    renderSelection({});

    expect(screen.queryByTestId('locked-models-section')).toBeNull();
  });

  it('keeps matching locked rows when a search matches no accessible model', async () => {
    locked.models = [paidModel, { ...paidModel, id: 'paid-opus', name: 'Claude Opus X', description: '' }];
    renderSelection({});

    fireEvent.change(screen.getByTestId('model-search-input').querySelector('input') as HTMLInputElement, {
      target: { value: 'opus' },
    });

    await waitFor(() => expect(screen.queryByTestId('locked-model-row-paid-text-model')).toBeNull());
    expect(screen.getByTestId('locked-model-row-paid-opus')).toBeInTheDocument();
    expect(screen.queryByTestId('model-selection-no-results')).toBeNull();
  });

  it('matches locked rows with a padded query', async () => {
    locked.models = [paidModel, { ...paidModel, id: 'paid-opus', name: 'Claude Opus X', description: '' }];
    renderSelection({});

    fireEvent.change(screen.getByTestId('model-search-input').querySelector('input') as HTMLInputElement, {
      target: { value: '  opus  ' },
    });

    await waitFor(() => expect(screen.queryByTestId('locked-model-row-paid-text-model')).toBeNull());
    expect(screen.getByTestId('locked-model-row-paid-opus')).toBeInTheDocument();
  });

  it('shows the locked group instead of the no-access message when only locked models exist', () => {
    locked.noAccessibleModels = true;
    renderSelection({});

    expect(screen.getByTestId('locked-model-row-paid-text-model')).toBeInTheDocument();
    expect(screen.queryByTestId('model-selection-no-access')).toBeNull();
  });

  it('shows the no-access message when there are neither accessible nor locked models', () => {
    locked.noAccessibleModels = true;
    locked.models = [];
    renderSelection({});

    expect(screen.getByTestId('model-selection-no-access')).toBeInTheDocument();
  });

  it('collapses locked twins and drops disabled locked models', () => {
    locked.models = [
      { ...paidModel, id: 'gpt-4.1', name: 'GPT-4.1' },
      { ...paidModel, id: 'gpt-4.1-2025-04-14', name: 'GPT-4.1' },
      { ...paidModel, id: 'retired-x', name: 'Retired X', disabled: true },
    ];
    renderSelection({});

    const section = screen.getByTestId('locked-models-section');
    expect(within(section).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByTestId('locked-model-row-retired-x')).toBeNull();
  });

  describe('by shown modality', () => {
    const lockedOf = (id: string, type: ModelInfo['type']) => ({ ...paidModel, id, name: id, type }) as ModelInfo;

    it('shows only locked video models under the video filter', () => {
      locked.models = [lockedOf('locked-video', 'video'), lockedOf('locked-text', 'text')];
      renderSelection({ showAllModels: false, modelFilter: 'video' });

      expect(screen.getByTestId('locked-model-row-locked-video')).toBeInTheDocument();
      expect(screen.queryByTestId('locked-model-row-locked-text')).toBeNull();
    });

    it('shows only locked image models for the image picker', () => {
      locked.models = [lockedOf('locked-image', 'image'), lockedOf('locked-text', 'text')];
      renderSelection({ showAllModels: false, modelFilter: 'image', imageModel: true });

      expect(screen.getByTestId('locked-model-row-locked-image')).toBeInTheDocument();
      expect(screen.queryByTestId('locked-model-row-locked-text')).toBeNull();
    });

    it('shows locked models of every modality under the All filter', () => {
      const ids = ['locked-text', 'locked-image', 'locked-video', 'locked-stt'];
      locked.models = [
        lockedOf(ids[0], 'text'),
        lockedOf(ids[1], 'image'),
        lockedOf(ids[2], 'video'),
        lockedOf(ids[3], 'speech-to-text'),
      ];
      renderSelection({ showAllModels: true, modelFilter: 'all' });

      for (const id of ids) expect(screen.getByTestId(`locked-model-row-${id}`)).toBeInTheDocument();
    });
  });
});
