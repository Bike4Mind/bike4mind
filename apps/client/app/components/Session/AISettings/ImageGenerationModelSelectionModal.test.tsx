import React from 'react';
import { render, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import {
  BFL_SAFETY_TOLERANCE,
  IMAGE_SIZE_CONSTRAINTS,
  ImageModels,
  ModelName,
  type ModelInfo,
} from '@bike4mind/common';
import { getThemeConfig } from '../../../utils/themes';

// Use the real app theme so MUI Joy sx callbacks that access custom palette tokens
// (e.g. theme.palette.aiSettings.modal.borderColor) resolve without throwing.
// Spreading getThemeConfig() avoids TypeScript's excess-property check on the extendTheme input.
const appTheme = extendTheme({ ...getThemeConfig() });

const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// ---- Mock useLLM ----
const mockSetLLM = vi.fn();
let mockSize: string = '1024x1024';
let mockImageModel: string = ImageModels.FLUX_PRO_1_1;
let mockQuality: string = 'standard';

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: () => ({
    model: 'gpt-4o',
    imageModel: mockImageModel,
    imageEditModel: ImageModels.GPT_IMAGE_1_5,
    setLLM: mockSetLLM,
    size: mockSize,
    quality: mockQuality,
    style: 'vivid',
    seed: null,
    output_format: 'png',
    width: undefined,
    height: undefined,
    aspect_ratio: undefined,
    safety_tolerance: 2,
    prompt_upsampling: false,
    temperature: 0.9,
  }),
}));

// ---- Mock data hooks ----
let mockModelInfo: Array<{ id: string; name: string }> = [];

vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ data: mockModelInfo }),
}));

vi.mock('@client/app/hooks/data/useModelStats', () => ({
  useModelStats: () => ({ data: undefined }),
}));

// ---- Capture setModel prop from ModelSelection ----
let capturedSetModel: ((model: ModelName) => void) | null = null;

vi.mock('@client/app/components/Session/ModelSelection', () => ({
  default: vi.fn(({ setModel }: { setModel: (m: ModelName) => void }) => {
    capturedSetModel = setModel;
    return <div data-testid="model-selection" />;
  }),
}));

// ---- Lightweight mocks for visual-only components ----
vi.mock('@client/app/components/help', () => ({
  ContextHelpButton: () => null,
}));

vi.mock('@client/app/utils/aiSettingsUtils', () => ({
  getModelPriceTier: () => ({ tier: 'Low', variant: 'green' }),
  isNewModel: () => false,
  getModelSpeedFromStats: () => 'fast',
  getModelSpeedVariant: () => 'success',
  getModelSpeedTooltip: () => 'Fast',
}));

vi.mock('./MetaDataChips', () => ({
  default: ({ label }: { label: string }) => <span data-testid="model-metadata-chip">{label}</span>,
}));

import { estimateImageCredits } from '@bike4mind/services/imageCost';
import ImageGenerationModelSelectionModal from './ImageGenerationModelSelectionModal';
import { formatImageToolPrice } from './useImageToolPrice';

// Before the scheduled image-model sunsets, so these cases hold whatever today is.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('ImageGenerationModelSelectionModal — handleModelChange size reset', () => {
  beforeEach(() => {
    mockSetLLM.mockClear();
    capturedSetModel = null;
  });

  it('resets size to GPT default when switching to a GPT model with a BFL-only size', async () => {
    mockSize = '1440x810'; // BFL-specific size that caused the production bug

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    expect(capturedSetModel).not.toBeNull();

    await act(async () => {
      capturedSetModel!(ImageModels.GPT_IMAGE_1_5 as ModelName);
    });

    expect(mockSetLLM).toHaveBeenCalledWith(
      expect.objectContaining({
        imageModel: ImageModels.GPT_IMAGE_1_5,
        size: IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_1.defaultSize,
      })
    );
  });

  it('does not override size when switching to a GPT model with a valid GPT size', async () => {
    mockSize = '1024x1024'; // valid GPT size

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    expect(capturedSetModel).not.toBeNull();

    await act(async () => {
      capturedSetModel!(ImageModels.GPT_IMAGE_1_5 as ModelName);
    });

    const lastCall = mockSetLLM.mock.calls[mockSetLLM.mock.calls.length - 1][0];
    expect(lastCall).not.toHaveProperty('size');
  });

  it('does not reset size when switching to a BFL model with a BFL size', async () => {
    mockSize = '1440x810'; // BFL size is valid for BFL models

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    expect(capturedSetModel).not.toBeNull();

    await act(async () => {
      capturedSetModel!(ImageModels.FLUX_PRO_1_1 as ModelName);
    });

    const lastCall = mockSetLLM.mock.calls[mockSetLLM.mock.calls.length - 1][0];
    expect(lastCall).not.toHaveProperty('size');
  });

  it('resets size for any BFL-specific size when switching to GPT model', async () => {
    mockSize = '1280x720'; // another BFL-only size

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {
      capturedSetModel!(ImageModels.GPT_IMAGE_1 as ModelName);
    });

    expect(mockSetLLM).toHaveBeenCalledWith(
      expect.objectContaining({
        size: IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_1.defaultSize,
      })
    );
  });
});

describe('ImageGenerationModelSelectionModal - gpt-image-2 size handling', () => {
  beforeEach(() => {
    mockSetLLM.mockClear();
    capturedSetModel = null;
  });

  afterEach(() => {
    mockImageModel = ImageModels.FLUX_PRO_1_1;
    mockSize = '1024x1024';
  });

  it('keeps a gpt-image-2 preset when switching to gpt-image-2', async () => {
    mockSize = '2048x2048'; // a gpt-image-2 preset, and not a gpt-image-1 size

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {
      capturedSetModel!(ImageModels.GPT_IMAGE_2 as ModelName);
    });

    const lastCall = mockSetLLM.mock.calls[mockSetLLM.mock.calls.length - 1][0];
    expect(lastCall).not.toHaveProperty('size');
  });

  it('keeps a custom size gpt-image-2 supports, and offers it in the size picker', async () => {
    // 1280x960 is the BFL default: it is not a gpt-image-2 preset but it does satisfy the
    // constraints, so it survives the switch. It must still be renderable, or the Select
    // shows blank and the user cannot see what they are about to generate.
    mockSize = '1280x960';
    mockImageModel = ImageModels.GPT_IMAGE_2;

    const { getByTestId } = render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {
      capturedSetModel!(ImageModels.GPT_IMAGE_2 as ModelName);
    });

    const lastCall = mockSetLLM.mock.calls[mockSetLLM.mock.calls.length - 1][0];
    expect(lastCall).not.toHaveProperty('size');
    expect(getByTestId('image-setting-size-select')).toHaveTextContent('1280x960');
  });

  it('resets a size gpt-image-2 rejects', async () => {
    mockSize = '1440x810'; // 810 is not a multiple of 16, so gpt-image-2 will not take it

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {
      capturedSetModel!(ImageModels.GPT_IMAGE_2 as ModelName);
    });

    expect(mockSetLLM).toHaveBeenCalledWith(
      expect.objectContaining({
        imageModel: ImageModels.GPT_IMAGE_2,
        size: IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_2.defaultSize,
      })
    );
  });
});

describe('ImageGenerationModelSelectionModal — safety_tolerance hard cap', () => {
  it('does not offer safety_tolerance values above the hard cap', () => {
    const { getByTestId, queryByText } = render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    const sliderInput = getByTestId('safety-tolerance-slider').querySelector('input') as HTMLInputElement;
    expect(sliderInput.max).toBe(String(BFL_SAFETY_TOLERANCE.MAX));
    expect(BFL_SAFETY_TOLERANCE.MAX).toBe(2);
    // The pre-cap top-of-scale mark must be gone from the UI copy
    expect(queryByText('🌶️ Spicy')).toBeNull();
  });
});

describe('ImageGenerationModelSelectionModal - FLUX.2 prompt enhancement', () => {
  afterEach(() => {
    mockImageModel = ImageModels.FLUX_PRO_1_1;
  });

  it.each([ImageModels.FLUX_2_KLEIN_4B, ImageModels.FLUX_2_KLEIN_9B, ImageModels.FLUX_2_KLEIN_9B_PREVIEW])(
    'hides unsupported prompt enhancement but retains safety controls for %s',
    model => {
      mockImageModel = model;
      const { queryByTestId, getByTestId } = render(
        <TestWrapper>
          <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
        </TestWrapper>
      );

      expect(queryByTestId('prompt-upsampling-switch')).toBeNull();
      expect(getByTestId('safety-tolerance-slider')).toBeInTheDocument();
    }
  );

  it.each([ImageModels.FLUX_2_MAX, ImageModels.FLUX_2_PRO, ImageModels.FLUX_2_PRO_PREVIEW, ImageModels.FLUX_2_FLEX])(
    'offers supported prompt enhancement for %s',
    model => {
      mockImageModel = model;
      const { getByTestId } = render(
        <TestWrapper>
          <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
        </TestWrapper>
      );

      expect(getByTestId('prompt-upsampling-switch')).toBeInTheDocument();
    }
  );
});

describe('ImageGenerationModelSelectionModal - settings the selected model ignores', () => {
  afterEach(() => {
    mockImageModel = ImageModels.FLUX_PRO_1_1;
  });

  it('disables Seed for a Gemini image model, which never receives it', () => {
    mockImageModel = ImageModels.GEMINI_3_PRO_IMAGE;

    const { getByTestId } = render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    expect(getByTestId('image-setting-seed-input').querySelector('input')).toBeDisabled();
  });

  it('leaves Seed editable for BFL, which honors it', () => {
    const { getByTestId } = render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    expect(getByTestId('image-setting-seed-input').querySelector('input')).not.toBeDisabled();
  });
});

describe('ImageGenerationModelSelectionModal - Image Size row', () => {
  afterEach(() => {
    mockImageModel = ImageModels.FLUX_PRO_1_1;
  });

  const renderModal = () =>
    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

  it.each([
    ImageModels.FLUX_PRO_ULTRA,
    ImageModels.FLUX_PRO_FILL,
    ImageModels.FLUX_KONTEXT_PRO,
    ImageModels.GROK_IMAGINE_IMAGE_QUALITY,
    ImageModels.GEMINI_3_PRO_IMAGE,
  ])('hides the row for %s, which takes no size', model => {
    mockImageModel = model;

    const { queryByTestId, getByTestId } = renderModal();

    expect(queryByTestId('image-setting-size-select')).toBeNull();
    // The rest of the settings still render, so the row is gone rather than the whole form.
    expect(getByTestId('image-setting-quality-select')).toBeInTheDocument();
  });

  it.each([ImageModels.FLUX_PRO_1_1, ImageModels.GPT_IMAGE_2])('shows the row for %s', model => {
    mockImageModel = model;

    const { getByTestId } = renderModal();

    expect(getByTestId('image-setting-size-select')).toBeInTheDocument();
  });
});

describe('ImageGenerationModelSelectionModal - Quality select', () => {
  beforeEach(() => {
    mockSetLLM.mockClear();
  });

  afterEach(() => {
    mockImageModel = ImageModels.FLUX_PRO_1_1;
    mockQuality = 'standard';
  });

  const qualityWrites = () =>
    mockSetLLM.mock.calls.filter(([update]) => update && Object.prototype.hasOwnProperty.call(update, 'quality'));

  it('leaves a GPT-Image quality the user picked alone', async () => {
    mockImageModel = ImageModels.GPT_IMAGE_2;
    mockQuality = 'high';

    const { getByTestId } = render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {});

    expect(qualityWrites()).toEqual([]);
    expect(getByTestId('image-setting-quality-select').textContent).toBe('High');
  });

  it('coerces a quality from the other vocabulary to the model default', async () => {
    mockImageModel = ImageModels.GPT_IMAGE_2;
    mockQuality = 'hd'; // DALL-E vocabulary, not offered for GPT-Image

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {});

    expect(mockSetLLM).toHaveBeenCalledWith({ quality: 'low' });
  });

  it('offers and keeps xhigh/max on a gpt-image-2.5 model', async () => {
    mockImageModel = ImageModels.GPT_IMAGE_2_5_SUNBURST;
    mockQuality = 'max';

    const { getByTestId } = render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {});

    expect(qualityWrites()).toEqual([]);
    expect(getByTestId('image-setting-quality-select').textContent).toBe('Max');
  });

  it('steps a max carried over to gpt-image-2 down to high, not the default', async () => {
    mockImageModel = ImageModels.GPT_IMAGE_2;
    mockQuality = 'max';

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {});

    expect(mockSetLLM).toHaveBeenCalledWith({ quality: 'high' });
  });

  it('does not touch quality while the dialog is closed', async () => {
    // ToolsSection mounts this component unconditionally, so a closed dialog must not
    // write to the shared LLM store - AdvancedAIModal edits the same field.
    mockImageModel = ImageModels.GPT_IMAGE_2;
    mockQuality = 'hd';

    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={false} onClose={vi.fn()} />
      </TestWrapper>
    );

    await act(async () => {});

    expect(qualityWrites()).toEqual([]);
  });
});

describe('ImageGenerationModelSelectionModal - transparent background chip', () => {
  afterEach(() => {
    mockImageModel = ImageModels.FLUX_PRO_1_1;
    mockModelInfo = [];
  });

  const renderChipLabels = (model: string) => {
    mockImageModel = model;
    mockModelInfo = [{ id: model, name: model }];
    const { queryAllByTestId } = render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    );
    return queryAllByTestId('model-metadata-chip').map(chip => chip.textContent);
  };

  it('flags a model that renders a real alpha channel', () => {
    expect(renderChipLabels(ImageModels.GPT_IMAGE_2_5_SUNBURST)).toContain('Transparent background');
  });

  it('does not flag gpt-image-2 or a provider that ignores the field', () => {
    expect(renderChipLabels(ImageModels.GPT_IMAGE_2)).not.toContain('Transparent background');
    expect(renderChipLabels(ImageModels.FLUX_PRO_1_1)).not.toContain('Transparent background');
  });
});

describe('ImageGenerationModelSelectionModal - credit price chip', () => {
  afterEach(() => {
    mockImageModel = ImageModels.FLUX_PRO_1_1;
    mockQuality = 'standard';
    mockSize = '1024x1024';
    mockModelInfo = [];
  });

  const renderPrice = () =>
    render(
      <TestWrapper>
        <ImageGenerationModelSelectionModal open={true} onClose={vi.fn()} />
      </TestWrapper>
    ).queryByTestId('image-model-credit-price')?.textContent;

  it('shows the credits settlement charges for one image at the saved quality and size', () => {
    mockImageModel = ImageModels.GPT_IMAGE_2;
    mockQuality = 'high';
    mockSize = '1536x1024';
    mockModelInfo = [{ id: ImageModels.GPT_IMAGE_2, name: 'GPT Image 2' }];
    const { requiredCredits } = estimateImageCredits({ id: ImageModels.GPT_IMAGE_2 } as ModelInfo, 1, {
      model: ImageModels.GPT_IMAGE_2,
      quality: 'high',
      size: '1536x1024',
    });
    expect(renderPrice()).toBe(formatImageToolPrice(requiredCredits));
  });

  it('prices a flat-rate model', () => {
    mockModelInfo = [{ id: ImageModels.FLUX_PRO_1_1, name: 'FLUX 1.1 [pro]' }];
    const { requiredCredits } = estimateImageCredits({ id: ImageModels.FLUX_PRO_1_1 } as ModelInfo, 1, {
      model: ImageModels.FLUX_PRO_1_1,
    });
    expect(renderPrice()).toBe(formatImageToolPrice(requiredCredits));
  });
});
