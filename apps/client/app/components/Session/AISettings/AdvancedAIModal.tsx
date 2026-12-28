import React, { ChangeEvent, startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dayjs from 'dayjs';
import {
  Box,
  Modal,
  ModalDialog,
  Sheet,
  Button,
  IconButton,
  Tabs,
  TabList,
  Tab,
  TabPanel,
  Typography,
  Stack,
  Input,
  Slider,
  Grid,
  Checkbox,
  Tooltip,
  Select,
  Option,
  Divider,
} from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import CheckIcon from '@mui/icons-material/Check';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import type { Theme } from '@mui/joy/styles';
import { useTheme } from '@mui/joy';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import {
  B4MLLMTools,
  BFL_SAFETY_TOLERANCE,
  FIXED_TEMPERATURE_MODELS,
  NO_TEMPERATURE_MODELS,
  IMAGE_SIZE_CONSTRAINTS,
  isBflImageModel,
  isClaudeModelId,
  supportsPromptUpsampling,
  ModelBackend,
  ModelInfo,
  ModelName,
  ChatModelName,
  ImageModels,
  OpenAIImageQuality,
  OpenAIImageSize,
  OpenAIImageStyle,
  UserReasoningEffort,
  isKontextModel as isKontextImageModel,
  ADAPTIVE_THINKING_MAX_TOKENS_FLOOR,
} from '@bike4mind/common';
import { isModelLocked, useAdminAssistantPlatformPays } from './modelLock';
import { reasonsWithinOutputBudget, sentMaxTokensFor } from '@bike4mind/llm-adapters/model-sizing';
import { INFINITE_VALUE } from '@client/app/components/FibonacciSlider';
import { ResearchModeConfiguration, ResearchModeState } from '@client/app/types/ResearchMode';
import { useLLM, LLMContextProps } from '@client/app/contexts/LLMContext';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useShallow } from 'zustand/react/shallow';
import { ResearchConfigPanel } from './ResearchConfigPanel';
import ToolsSection from './ToolsSection';
import { AudioGenerationSettings } from './AudioGenerationSettings';
import SquareSlideToggle from '@client/app/components/SquareSlideToggle';

import ModelSelection from '../ModelSelection';
import { ModelDataHandlingNotice } from './ModelDataHandlingNotice';
import {
  BEDROCK_BADGE_BG,
  CapabilityIndicators,
  CornerBadge,
  MetricIndicators,
  ModelSpeed,
  NEW_BADGE_BG,
  SelectedCheckIcon,
  SpecPill,
  formatContextWindow,
  formatNumber,
} from './modelIndicators';
import MetadataChip from './MetaDataChips';
import {
  buildModelSelectionPatch,
  ChipVariant,
  computeDefaultMaxTokens,
  formatTokenBudget,
  getModelPriceTier,
  getModelSpeedFromStats,
  getModelSpeedTooltip,
  getModelSpeedVariant,
  getPriceTierTooltip,
  isNewModel,
} from '@client/app/utils/aiSettingsUtils';
import { useModelStats } from '@client/app/hooks/data/useModelStats';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useUser } from '@client/app/contexts/UserContext';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import { api } from '@client/app/contexts/ApiContext';
import { MobileTopBar } from '@client/app/components/MobileTopBar';
import { brand, grayAlpha, green, greenAlpha } from '@client/app/utils/themes/colors';

import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { thinkingForSend } from '@client/app/utils/thinkingPayload';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { ContextHelpButton, FieldTooltip, FIELD_TOOLTIPS } from '@client/app/components/help';
import {
  ASPECT_RATIO_INERT_NOTE,
  OUTPUT_FORMAT_INERT_NOTE,
  ignoresAspectRatio,
  ignoresOutputFormat,
  ignoresSeed,
  ignoresUpsamplingAndSeed,
  seedInertNote,
  withInertNote,
} from './inertImageSettings';
import { imageSizeUpdate } from './imageSizeUpdate';
import { reasoningEffortOptionsFor, type ReasoningEffortOption } from './reasoningEffortOptions';
import { defaultImageSize, getAvailableImageSizes, showsImageSizeRow } from './imageSizeOptions';
import { useAdvancedAISettings } from './useAdvancedAISettingsStore';
import { HEADER_ICON_BUTTON_SX } from './headerIconButtonSx';
import { TabIntro } from './TabIntro';
import { isImageModel } from '@client/app/utils/commands';
import { usesDefaultSampling } from '@client/app/utils/samplingParams';
import { updateSessionToServer } from '@client/app/utils/sessionsAPICalls';
import { ImageTemplatePanel } from '../ImageTemplates/ImageTemplatePanel';

/**
 * Width shared by every settings control, so the column lines up on both edges. Narrower controls
 * (the Prompt Upsampling toggle) are right-aligned inside a box of this width rather than resized.
 */
const SETTINGS_CONTROL_WIDTH = '120px';

const commonInputStyles = (_mode: string) => ({
  width: SETTINGS_CONTROL_WIDTH,
  height: '36px',
  // Out of flow deliberately: in flow the spinner reserves ~15px at the right, so `textAlign:
  // center` centres the value across the remaining width and it lands left of the real centre.
  // Matches the Select indicator, which is pulled out of flow for the same reason.
  '& input[type=number]::-webkit-inner-spin-button, & input[type=number]::-webkit-outer-spin-button': {
    opacity: 1,
    position: 'absolute',
    right: '6px',
    top: '50%',
    transform: 'translateY(-50%)',
    margin: 0,
  },
  '& input': {
    textAlign: 'center',
  },
  borderRadius: 8,
  border: `1px solid`,
  // Background and border deliberately match the sidenav search field (`Session/SearchBar.tsx`)
  // so text entry looks the same wherever it appears. Both are palette tokens, so light and dark
  // follow without a mode branch here.
  borderColor: 'border.input',
  backgroundColor: (theme: Theme) => theme.palette.searchbar.background,
  color: 'text.primary',
  // Same hover as the Reset button in this section's header, so every control here responds
  // identically. Kept in the shared helper rather than per control - the selects previously
  // hovered to a neutral border while the inputs did not react at all. Excludes the disabled
  // state, which Temperature uses on fixed-temperature models and which must not look clickable.
  '&:not(.Mui-disabled):hover': {
    backgroundColor: 'primary.softHoverBg',
    borderColor: 'primary.plainColor',
  },
});

const commonSelectStyles = (mode: string) => ({
  ...commonInputStyles(mode || 'light'),
  fontSize: '14px',
  '& .MuiSelect-button': {
    textAlign: 'center',
    justifyContent: 'center',
  },
});

const commonTextTitleStyles = {
  color: 'text.primary',
  fontSize: '16px',
};

/**
 * Shared by every Advanced Settings dropdown. Response History and Reasoning Effort each carried
 * this inline while the image-model selects had none, so the same control rendered with a
 * different indicator, hover and focus depending on which model was open.
 */
const settingsSelectSx = (mode: string) => ({
  ...commonSelectStyles(mode),
  '& .MuiSelect-indicator': {
    color: 'var(--joy-palette-text-tertiary)',
    transition: '0.2s',
    // Joy sizes the glyph from --Icon-fontSize (fontSize.xl, 20px, for a md Select), so the box
    // has to shrink with it or the icon overflows. Inset matches the number inputs' spinner.
    '--Icon-fontSize': '16px',
    width: '16px',
    height: '16px',
    // Joy renders this in flow after the button, and the button is `flex: 1` - so it shrinks by the
    // chevron's ~25px footprint and a centred value sits ~12px left of the control's real centre,
    // visibly out of line with the number inputs. Absolute takes it out of the button's width
    // calculation; `pointerEvents: none` keeps clicks on the chevron opening the listbox.
    position: 'absolute',
    right: '6px',
    top: '50%',
    transform: 'translateY(-50%)',
    margin: 0,
    pointerEvents: 'none',
  },
  '&[aria-expanded="true"] .MuiSelect-indicator': {
    transform: 'rotate(180deg)',
  },
  // Hover comes from commonInputStyles; a `&:hover` here would replace it wholesale rather than
  // merge, which is how the selects ended up with a different hover to the inputs.
  '&.Mui-focused': {
    borderColor: 'var(--joy-palette-primary-500)',
    boxShadow: '0 0 0 3px var(--joy-palette-primary-200)',
  },
});

const SETTINGS_SELECT_SLOT_PROPS = {
  button: {
    sx: {
      whiteSpace: 'nowrap',
      justifyContent: 'center',
    },
  },
  listbox: {
    sx: {
      '& .MuiOption-root': {
        justifyContent: 'center',
        fontSize: '0.875rem',
      },
    },
  },
} as const;

/**
 * Fits the longest label ("Prompt Upsampling") plus its tooltip icon. A fixed column is what makes
 * labels and controls each line up down the whole list; the alternative, pushing the pair to
 * opposite edges of the row, leaves ~600px of dead space in this 820px dialog and the eye loses
 * which control belongs to which label.
 */
const SETTINGS_LABEL_WIDTH = '164px';

/** Vertical rhythm between rows, and between the text and image-model groups. */
const SETTINGS_ROW_GAP = '24px';

/**
 * Height of the model details screen's sticky header (16px padding, a 32px control, 16px padding).
 * Fixed rather than content-driven for two reasons: it stops the bar changing height when "Use this
 * model" is replaced by the shorter "Current model" label, and it gives the scrollbar track a margin
 * to sit below - the header is inside the scroll container, so without it the bar runs up alongside
 * the header instead of starting under it the way the model list's starts under the tabs.
 */
const MODEL_DETAILS_HEADER_HEIGHT = '64px';

/**
 * One Advanced Settings row: label (plus optional help icon) in the fixed column, control after it.
 * Controls size themselves via `commonInputStyles` / `settingsSelectSx`, which share a width, so
 * the control column lines up without this needing to constrain its children.
 */
const SettingsRow: React.FC<{
  label: string;
  tooltip?: string;
  children: React.ReactNode;
}> = ({ label, tooltip, children }) => (
  <Box sx={{ display: 'flex', alignItems: 'center', gap: '20px' }}>
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        // No room for a fixed column on mobile, so the pair splits the row evenly instead.
        width: { xs: 'auto', sm: SETTINGS_LABEL_WIDTH },
        flex: { xs: '1 1 0%', sm: '0 0 auto' },
      }}
    >
      <Typography level="body-sm">{label}</Typography>
      {tooltip && (
        <FieldTooltip
          ariaLabel={`Help: ${label}`}
          content={tooltip}
          data-testid={`field-tooltip-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
        />
      )}
    </Box>
    {children}
  </Box>
);

interface ImageSettingOption {
  value: string;
  label: string;
}

// `onChange` uses method syntax (not an arrow-function property) so TS applies bivariant
// parameter checking - the concrete settings built in `imageSettings` each have a narrower
// `onChange` (e.g. `(value: OpenAIImageSize | null) => void`) that wouldn't otherwise satisfy
// this shared, wider signature.
interface ImageSettingItem {
  label: string;
  type: 'select' | 'input';
  value: string | undefined;
  tooltip?: string;
  testId?: string;
  options?: ImageSettingOption[];
  inputProps?: Record<string, unknown>;
  // Set when the selected model ignores the setting: the row stays visible but cannot be edited.
  disabled?: boolean;
  onChange(value: string | number | null | undefined): void;
}

/**
 * Every value the BFL safety cap actually allows. Derived from the constant rather than hardcoded so
 * the list cannot outlive a change to `MAX` - which is exactly how the old slider ended up offering
 * marks at 4 and 6 after the cap dropped to 2.
 */
const SAFETY_TOLERANCE_LABELS = ['Strict', 'Moderate', 'Relaxed'];
const SAFETY_TOLERANCE_OPTIONS = Array.from(
  { length: BFL_SAFETY_TOLERANCE.MAX - BFL_SAFETY_TOLERANCE.MIN + 1 },
  (_, i) => {
    const value = BFL_SAFETY_TOLERANCE.MIN + i;
    return { value, label: SAFETY_TOLERANCE_LABELS[i] ?? String(value) };
  }
);

const ReasoningEffortSelector: React.FC<{
  model: ModelName;
  mode: 'dark' | 'light';
  options: ReasoningEffortOption[];
  readOnly: boolean;
}> = ({ model, mode, options, readOnly }) => {
  const { currentUser, setCurrentUser } = useUser();
  const currentValue: UserReasoningEffort = currentUser?.preferredReasoningEffort ?? 'auto';
  const offersCurrent = options.some(o => o.value === currentValue);

  // The preference is shared by every model, so a level this one does not offer goes back to 'auto'.
  // Not while previewing: that would rewrite the active model's setting from a model that is not running.
  useEffect(() => {
    if (offersCurrent || readOnly || !currentUser) return;
    const resetPreference = async () => {
      try {
        const response = await api.put(`/api/users/${currentUser.id}/update`, { preferredReasoningEffort: 'auto' });
        setCurrentUser(response.data);
      } catch (error) {
        console.error('Failed to reset reasoning effort:', error);
      }
    };
    void resetPreference();
  }, [currentUser, model, offersCurrent, readOnly, setCurrentUser]);

  const handleChange = async (_: unknown, newValue: UserReasoningEffort | null) => {
    if (!currentUser || newValue === null) return;
    try {
      const response = await api.put(`/api/users/${currentUser.id}/update`, {
        preferredReasoningEffort: newValue,
      });
      setCurrentUser(response.data);
    } catch (error) {
      console.error('Failed to update reasoning effort preference:', error);
    }
  };

  return (
    <Stack spacing={0.75}>
      <SettingsRow label="Reasoning Effort" tooltip={FIELD_TOOLTIPS.reasoningEffort}>
        <Select
          data-testid="reasoning-effort-select"
          value={currentValue}
          onChange={handleChange}
          indicator={<KeyboardArrowDownIcon />}
          sx={settingsSelectSx(mode || 'light')}
          slotProps={SETTINGS_SELECT_SLOT_PROPS}
        >
          {options.map(opt => (
            <Option key={opt.value} value={opt.value}>
              {opt.label}
            </Option>
          ))}
        </Select>
      </SettingsRow>
      {isClaudeModelId(model) && (
        <Typography level="body-xs" textColor="text.secondary" data-testid="reasoning-effort-thinking-precedence">
          Explicit effort overrides Thinking. Auto follows Thinking and model defaults.
          {options.some(option => option.value === 'none') ? ' None turns reasoning off.' : ''}
        </Typography>
      )}
    </Stack>
  );
};

interface SelectedModelDetailsProps {
  /**
   * The screen is showing a model that is not the active one. Every field below is a shared
   * setting, so editing one would reconfigure the running model rather than this one - the
   * controls stay visible so you can see what the model offers, but they are inert until
   * "Use this model" makes it yours.
   */
  readOnly?: boolean;
  modelInfo: ModelInfo | null;
  model: ModelName;
  setLLM: (updates: Partial<LLMContextProps>) => void;
  setSpokenWords: (words: number) => void;
  historyLines: number;
  setHistoryLines: (lines: number) => void;
  isImageModel: (model: ModelName) => boolean;
  isKontextModel: boolean;
  priceTierInfo: { tier: string; variant: ChipVariant };
  maxTokens: number;
  maxContextWindow: number;
  getPriceTierTooltip: (tier: string) => string;
  metricsLoading: boolean;
  modelSpeed: ModelSpeed | null;
  getModelSpeedVariant: (speed: 'fast' | 'medium' | 'slow') => ChipVariant;
  getModelSpeedTooltip: (speed: 'fast' | 'medium' | 'slow') => string;
  INFINITE_VALUE: number;
  BFL_SAFETY_TOLERANCE: { DEFAULT: number; MIN: number; MAX: number };
  ImageModels: typeof ImageModels;
  tools: B4MLLMTools[];
  onRollDice: () => void;
  disabledTools?: readonly string[];
  isMobile: boolean;
  max_tokens: number;
  temperature: number;
  handleTemperatureChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  spokenWords: number;
  liveAI: boolean;
  setLiveAI: (enabled: boolean) => void;
  stream: boolean;
  setStream: (enabled: boolean) => void;
  voiceOver: boolean;
  imageSettings: ImageSettingItem[];
  prompt_upsampling: boolean;
  safety_tolerance: number;
  commonTextTitleStyles: typeof commonTextTitleStyles;
  commonInputStyles: typeof commonInputStyles;
  mode: 'dark' | 'light';
}

interface AdvancedAIModalProps {
  open: boolean;
  onClose: () => void;
  spokenWords: number;
  setSpokenWords: (words: number) => void;
  stream: boolean;
  setStream: (enabled: boolean) => void;
  voiceOver: boolean;
  onRollDice: () => void;
  /** The current session's `disabledTools`, hidden from the Tools section. */
  disabledTools?: readonly string[];
}

const ResetButton: React.FC<{
  modelInfo: ModelInfo;
  model: ModelName;
  setLLM: (updates: Partial<LLMContextProps>) => void;
  setSpokenWords: (words: number) => void;
  setHistoryLines: (lines: number) => void;
  isImageModel: (model: ModelName) => boolean;
  BFL_SAFETY_TOLERANCE: { DEFAULT: number; MIN: number; MAX: number };
  INFINITE_VALUE: number;
  ImageModels: typeof ImageModels;
  width?: string;
  height?: string;
  top?: string;
  right?: string;
}> = ({
  modelInfo,
  model,
  setLLM,
  setSpokenWords,
  setHistoryLines,
  isImageModel,
  BFL_SAFETY_TOLERANCE,
  INFINITE_VALUE,
  ImageModels,
  height = '32px',
}) => {
  const handleReset = () => {
    const defaultMaxTokens = computeDefaultMaxTokens(modelInfo);

    let quality: OpenAIImageQuality | undefined;

    if (!isImageModel(model)) {
      quality = undefined;
    } else if (model === ImageModels.GPT_IMAGE_1) {
      quality = 'low';
    } else {
      quality = 'standard';
    }

    setLLM({
      max_tokens: defaultMaxTokens,
      temperature: FIXED_TEMPERATURE_MODELS.has(model) ? 1.0 : 0.9,
      top_p: 1.0,
      size: isImageModel(model) ? '1024x1024' : undefined,
      quality,
      style: isImageModel(model) && model !== ImageModels.GPT_IMAGE_1 && !isBflImageModel(model) ? 'vivid' : undefined,
      seed: undefined,
      width: undefined,
      height: undefined,
      aspect_ratio: undefined,
      output_format: isImageModel(model) ? 'png' : undefined,
      prompt_upsampling: supportsPromptUpsampling(model) ? false : undefined,
      safety_tolerance: isBflImageModel(model) ? BFL_SAFETY_TOLERANCE.DEFAULT : undefined,
    });
    setSpokenWords(200);
    setHistoryLines(INFINITE_VALUE);
  };

  // Names what handleReset above actually clears. The previous copy listed only temperature, tokens,
  // spoken words and response history, so it understated the scope badly on image models: the reset
  // also wipes size, quality, style, width, height, aspect ratio, output format, prompt upsampling,
  // safety tolerance and - the one value nobody can reconstruct from memory - the seed.
  // Reasoning effort is called out because it is a user-level preference stored server-side, so this
  // button genuinely cannot reset it despite being labelled "Reset advanced settings".
  const resetScope = isImageModel(model)
    ? 'temperature and every image setting, including the seed'
    : 'temperature, output tokens, response history and spoken words';
  const resetExclusions =
    reasoningEffortOptionsFor(model, modelInfo).length > 0
      ? 'Tools and reasoning effort are not affected.'
      : 'Tools are not affected.';
  const tooltip = `Resets ${resetScope} to this model's defaults. ${resetExclusions}`;

  return (
    <Tooltip title={tooltip}>
      <IconButton
        data-testid="advanced-settings-reset-btn"
        size="sm"
        variant="outlined"
        onClick={handleReset}
        sx={{
          p: 1,
          borderRadius: '6px',
          width: 'auto',
          height: `${height} !important`,
          minHeight: `${height} !important`,
          maxHeight: `${height} !important`,
          border: '1px solid',
          borderColor: 'var(--joy-palette-border-light)',
          '&:hover': {
            backgroundColor: 'primary.softHoverBg',
            borderColor: 'primary.plainColor',
          },
        }}
      >
        <RestartAltIcon
          sx={{
            display: { xs: 'none', sm: 'block' },
            width: { xs: '12px', sm: '16px' },
            height: { xs: '12px', sm: '16px' },
            mr: { xs: 0, sm: 1 },
          }}
        />
        <Typography
          sx={{
            fontWeight: '400',
            fontSize: { xs: '12px', sm: '14px' },
            color: 'text.primary',
          }}
        >
          Reset
        </Typography>
      </IconButton>
    </Tooltip>
  );
};

// Catalog cutoffs are ISO dates whose day is always 01, i.e. month precision - so rendering
// the raw "2024-04-01" implies a day the data does not have.
const formatTrainingCutoff = (cutoff: string): string => {
  const parsed = dayjs(cutoff);
  return parsed.isValid() ? parsed.format('MMM YYYY') : cutoff;
};

// Larger than the model list's 24px: this screen has the room, and they are the only
// indicators on it rather than competing with a card's own controls.
const INDICATOR_SIZE = 32;

/**
 * Floor for the output-token slider. Replaces `max(1024, min(2048, ctx / 4))`, whose other two
 * branches were dead for any window of 8192 or more - i.e. every current model - so the floor was
 * 2048 by accident rather than by intent. Now the slider is the only control here, so it says so.
 */
const MIN_OUTPUT_TOKENS = 2048;

/**
 * Checked-state frame for the Advanced Settings checkboxes: green border at 75% over a 10% green
 * fill instead of Joy's solid green.
 *
 * Requires the checkbox to be pinned to `variant="outlined"` - Joy otherwise swaps to `solid`
 * on check, and these vars only feed the outlined variant. Set as CSS vars rather than
 * backgroundColor/borderColor because Joy resolves the variant through them, so a plain value
 * in sx is ignored.
 */
const AGENT_FRAME_CHECKBOX_SX = {
  '--variant-outlinedColor': green[800],
  '--variant-outlinedBorder': `${green[800]}BF`, // BF = 75%
  '--variant-outlinedHoverBorder': `${green[800]}BF`,
  '--variant-outlinedBg': greenAlpha[800][10],
  '--variant-outlinedHoverBg': greenAlpha[800][10],
  '--variant-outlinedActiveBg': greenAlpha[800][10],
  // Joy sizes the tick at --Checkbox-size, i.e. the full 20px box, leaving it edge to edge with
  // no breathing room inside the frame. The svg rule is not redundant: Joy's own icon reads the
  // var, but Stream passes a Material CheckIcon that ignores it.
  '--Icon-fontSize': '14px',
  '& svg': { fontSize: 'var(--Icon-fontSize)' },
} as const;

/**
 * Unchecked frame: the same border token the Reset button sitting beside these carries, so the
 * whole row reads as one set of controls, and the model list/grid card hover fill.
 *
 * The hover border is pinned to the resting value - Joy would otherwise tint it toward the
 * success palette on hover, which reads as a half-checked state. Active matches hover so a
 * click does not flash a third colour on the way to checked.
 */
const PLAIN_FRAME_CHECKBOX_SX = {
  '--variant-outlinedBorder': 'var(--joy-palette-border-light)',
  '--variant-outlinedHoverBorder': 'var(--joy-palette-border-light)',
  '--variant-outlinedHoverBg': 'var(--joy-palette-aiSettings-modelCard-hoverBackground)',
  '--variant-outlinedActiveBg': 'var(--joy-palette-aiSettings-modelCard-hoverBackground)',
} as const;

const SelectedModelDetails: React.FC<SelectedModelDetailsProps> = ({
  modelInfo,
  model,
  readOnly = false,
  setLLM,
  setSpokenWords,
  setHistoryLines,
  historyLines,
  isImageModel,
  isKontextModel,
  priceTierInfo,
  maxTokens,
  maxContextWindow,
  getPriceTierTooltip,
  metricsLoading,
  modelSpeed,
  getModelSpeedVariant,
  getModelSpeedTooltip,
  INFINITE_VALUE,
  BFL_SAFETY_TOLERANCE,
  ImageModels,
  tools,
  onRollDice,
  disabledTools,
  isMobile,
  max_tokens,
  temperature,
  handleTemperatureChange,
  spokenWords,
  liveAI,
  setLiveAI,
  stream,
  setStream,
  voiceOver,
  imageSettings,
  prompt_upsampling,
  safety_tolerance,
  commonTextTitleStyles,
  commonInputStyles,
  mode,
}) => {
  const thinking = useLLM(s => s.thinking);
  if (!modelInfo) return null;

  // brand[800] is under 4.5:1 as small text on a dark surface.
  const noteColor = mode === 'dark' ? brand[500] : brand[800];

  const isDefaultSampling = usesDefaultSampling(modelInfo);
  const isFixedTemperature = FIXED_TEMPERATURE_MODELS.has(model);

  // Provider and capability notices, rendered as one stacked block below the description.
  const notices: Array<{ key: string; content: React.ReactNode }> = [
    // Every model gets this line, named for the route that serves it (see ModelDataHandlingNotice).
    { key: 'data-handling', content: <ModelDataHandlingNotice model={modelInfo} /> },
    // The tools section is hidden outright for these models, so this line is the only
    // thing that explains the absence.
    ...(modelInfo.supportsTools ? [] : [{ key: 'no-tools', content: 'Selected AI model does not support tools' }]),
    // Both of these used to render inside Advanced Settings with this exact styling, which put
    // the same kind of message in two places. They are statements about the model, so they
    // belong with the others.
    ...(model === ImageModels.GPT_IMAGE_1
      ? [
          {
            key: 'gpt-image-constraints',
            content:
              'This model has specific parameter constraints. Some settings like Style are not available, and invalid parameters will be automatically adjusted to compatible values.',
          },
        ]
      : []),
    ...(isKontextModel
      ? [
          {
            key: 'kontext-input',
            content:
              'This model transforms existing images. Either upload an image to the workbench or use a recently generated image from this conversation, then describe how you want it changed.',
          },
        ]
      : []),
  ];

  // Token allocation read-outs. max_tokens is the output budget, bounded by the model's own
  // ceiling - never a share of the context window. The server reserves the whole budget out of
  // the window when it computes maxSafeInputTokens (see aiSettingsUtils), so the remainder is
  // what prompt + history actually get.
  // While previewing, the stored budget belongs to the ACTIVE model and can sit outside this
  // model's range entirely (128000 against gemini-2.5-pro's 8192 ceiling, which would also make
  // the input remainder negative). Show the default that selecting it would apply instead - that
  // is genuinely what you get, since buildModelSelectionPatch recomputes it on every switch.
  const outputTokens = readOnly ? computeDefaultMaxTokens(modelInfo) : (max_tokens ?? 4096);
  const reasoningEffortOptions = reasoningEffortOptionsFor(model, modelInfo);
  // A derived ceiling states nothing about the model (see computeDefaultMaxTokens), so the
  // slider's range must not fall back below the default it just rendered above - that would
  // put the read-out outside its own track and snap the budget back down on the first drag.
  const outputCeiling =
    modelInfo.maxOutputTokensDerived === true
      ? Math.max(modelInfo.max_tokens ?? 0, computeDefaultMaxTokens(modelInfo))
      : (modelInfo.max_tokens ?? 16384);
  const contextWindow = modelInfo.contextWindow ?? 0;
  const inputTokens = Math.max(0, contextWindow - outputTokens);
  // A slider needs a range to be worth drawing. Four Llama models in the catalog advertise exactly
  // MIN_OUTPUT_TOKENS as their ceiling, so min and max coincide and the handle cannot move; below it
  // the bounds would invert outright, which MUI leaves undefined. The read-out and the sentence below
  // still state the budget, so nothing is lost by omitting the track.
  const isOutputAdjustable = outputCeiling > MIN_OUTPUT_TOKENS;
  // A model that reasons inside this budget can spend all of it before writing a reply, and the
  // server sends the value as set (resolveOutputMaxTokens), so warn below the floor it would give an
  // unset budget. Measured on what is sent, as the server's sentBelowReasoningFloor telemetry is: with
  // thinking on, the Anthropic adapters already raise it to the floor (sentMaxTokensFor).
  const reasoningFloor = Math.min(ADAPTIVE_THINKING_MAX_TOKENS_FLOOR, outputCeiling);
  const isBelowReasoningFloor =
    !readOnly &&
    reasonsWithinOutputBudget(modelInfo) &&
    sentMaxTokensFor(modelInfo, thinkingForSend(thinking, modelInfo), outputTokens) < reasoningFloor;

  // The session-wide switches, defined once and rendered two ways. Desktop keeps them inline beside
  // the section title; mobile has no room for four controls on that row, so there the title keeps
  // only Reset and these become rows at the top of the settings list, aligned with everything below.
  const coreToggles = [
    {
      key: 'ai',
      label: 'AI',
      control: (
        <Checkbox
          checked={liveAI}
          onChange={() => setLiveAI(!liveAI)}
          disabled={voiceOver}
          title="Use AI"
          color="success"
          variant="outlined"
          sx={liveAI ? AGENT_FRAME_CHECKBOX_SX : PLAIN_FRAME_CHECKBOX_SX}
        />
      ),
    },
    ...(!isImageModel(model)
      ? [
          {
            key: 'stream',
            label: 'Stream',
            control: (
              <Checkbox
                checkedIcon={<CheckIcon sx={{ color: 'success.plainColor' }} />}
                checked={stream}
                onChange={() => setStream(!stream)}
                disabled={voiceOver}
                title={stream ? 'Streaming responses' : 'Not streaming'}
                color="success"
                variant="outlined"
                sx={stream ? AGENT_FRAME_CHECKBOX_SX : PLAIN_FRAME_CHECKBOX_SX}
              />
            ),
          },
        ]
      : []),
  ];

  return (
    <>
      {/* Selected Model Details */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'flex-start',
          flexDirection: 'column',
        }}
      >
        {/* Chips and notices; the title, description and reset live in the dialog header */}
        <Box sx={{ width: '100%' }}>
          {notices.length > 0 && (
            <Stack direction="column" gap="4px" sx={{ mt: '16px' }}>
              {notices.map(notice => (
                <Typography
                  key={notice.key}
                  level="body-xs"
                  data-testid={`model-details-notice-${notice.key}`}
                  sx={{
                    color: noteColor,
                    fontSize: '14px',
                    fontWeight: '500',
                  }}
                >
                  {notice.content}
                </Typography>
              ))}
            </Stack>
          )}

          {/* Specs then capabilities in one run. The editable Input/Output controls live in the
              token allocation section below, so the numbers here state the model's own limits.
              Indicators are the same components as the model list, so the glyphs carry over. */}
          <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" alignItems="center" sx={{ mt: 2 }}>
            {modelInfo.trainingCutoff && (
              <SpecPill
                label="Cutoff"
                value={formatTrainingCutoff(modelInfo.trainingCutoff)}
                tooltip="Model knowledge cutoff - the model has no awareness of events after this date"
                size={INDICATOR_SIZE}
                filled
              />
            )}
            {/* Abbreviated to match the cards; the tooltips carry the exact figures, which the
                abbreviation cannot always represent (most values are powers of two). */}
            <SpecPill
              label="ctx"
              value={formatContextWindow(modelInfo.contextWindow)}
              tooltip={`${formatNumber(modelInfo.contextWindow)} token context window`}
              size={INDICATOR_SIZE}
              filled
            />
            <SpecPill
              label="max"
              value={formatContextWindow(modelInfo.max_tokens)}
              tooltip={`${formatNumber(modelInfo.max_tokens)} maximum output tokens`}
              size={INDICATOR_SIZE}
              filled
            />

            {modelInfo.disabled ? (
              <MetadataChip
                label="Unavailable"
                mode={mode}
                variant="red"
                tooltip={modelInfo.disabledReason ?? 'This model is currently unavailable'}
              />
            ) : (
              <>
                <MetricIndicators
                  priceTier={priceTierInfo}
                  modelSpeed={modelSpeed}
                  statsLoading={metricsLoading}
                  model={modelInfo}
                  size={INDICATOR_SIZE}
                  filled
                />
                <CapabilityIndicators model={modelInfo} size={INDICATOR_SIZE} filled />
              </>
            )}
          </Stack>
        </Box>
      </Box>

      <Divider
        sx={{
          backgroundColor: grayAlpha[150][20],
          width: '100%',
          px: 4,
          height: '1px',
          mx: 'auto',
          my: '28px',
        }}
      />

      {/* Tool Components. Hidden for models that cannot run tools - the notice above the specs
          carries that message here, so ToolsSection's own centered placeholder would duplicate
          it. The placeholder stays in place for the composer's tools dropdown, which has no
          other surface to say it on. */}
      {modelInfo.supportsTools && (
        <>
          {/* inert rather than a `disabled` prop on each of the ~28 rows: it removes the whole
              subtree from pointer AND keyboard interaction in one place, and ToolsSection is shared
              with the composer dropdown, which must keep working normally. */}
          <Box inert={readOnly || undefined}>
            <ToolsSection
              tools={tools}
              setTools={newTools => setLLM({ tools: newTools })}
              model={model}
              onRollDice={onRollDice}
              columns={isMobile ? 1 : 2}
              readOnly={readOnly}
              disabledTools={disabledTools}
            />
          </Box>
          <Divider
            sx={{
              backgroundColor: grayAlpha[150][20],
              width: '100%',
              height: '1px',
              mx: 'auto',
              my: '28px',
            }}
          />
        </>
      )}

      {/* Same inert + dimmed treatment the tools block above gets, so the whole read-only state
          reads as one thing. Replaces per-control `disabled`, which greyed these with Joy's own
          disabled palette and so never matched the tools rows beside them. */}
      <Box inert={readOnly || undefined}>
        {/* Advanced Settings */}
        <Box sx={{ p: 0 }}>
          {/* Plain flex row, not a Grid container: `spacing` puts negative margins on the
            container and compensating padding on Grid *items*, and these children are not items -
            so the title and Reset hung outside the dialog's content box on both edges. */}
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'row',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 1,
              mb: '32px',
              opacity: readOnly ? 0.6 : 1,
            }}
          >
            <Typography level="body-sm" sx={commonTextTitleStyles}>
              Advanced Settings
            </Typography>
            {/* Core Tools. Hidden entirely while previewing: these are session-wide switches and a
                reset, none of which mean anything for a model you are not running. */}
            {!readOnly && (
              <Box
                sx={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '20px',
                  mb: 0,
                  alignItems: 'center',
                  fontSize: '14px',
                }}
              >
                {/* Label before control, matching the Smart tools and Research Mode toggles. */}
                {!isMobile &&
                  coreToggles.map(toggle => (
                    <Box key={toggle.key} sx={{ display: 'flex', alignItems: 'center', gap: '.5rem' }}>
                      <Typography level="body-sm" sx={{ flexGrow: 0 }}>
                        {toggle.label}
                      </Typography>
                      {toggle.control}
                    </Box>
                  ))}

                {/* Sits with the controls it resets. Everything handleReset touches - the token
                allocation below, temperature, spoken words, response history - lives in this
                section; tools are deliberately not among them, which is why this is not a
                whole-dialog reset. */}
                <ResetButton
                  modelInfo={modelInfo}
                  model={model}
                  setLLM={setLLM}
                  setSpokenWords={setSpokenWords}
                  setHistoryLines={setHistoryLines}
                  isImageModel={isImageModel}
                  BFL_SAFETY_TOLERANCE={BFL_SAFETY_TOLERANCE}
                  INFINITE_VALUE={INFINITE_VALUE}
                  ImageModels={ImageModels}
                />
              </Box>
            )}
          </Box>

          {readOnly && (
            <Typography
              level="body-sm"
              data-testid="advanced-settings-readonly-note"
              // Full strength on purpose: it is the instruction for getting out of this state, so it
              // must not read as part of the dimmed content. Hence the dimming sits on the blocks
              // around it rather than on the wrapper - a child cannot undo a parent's opacity.
              sx={{
                color: noteColor,
                fontSize: '14px',
                fontWeight: '500',
                lineHeight: 1.4,
                mt: '-16px',
                mb: '24px',
              }}
            >
              These are the settings this model supports. Use this model to adjust them.
            </Typography>
          )}

          {/* Mobile only: the switches the title row cannot fit, as rows sharing SettingsRow's
            label column so they line up with the settings below. Each control sits in a box of the
            shared control width and hugs its right edge, matching the inputs. */}
          {!readOnly && isMobile && (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: SETTINGS_ROW_GAP, mb: SETTINGS_ROW_GAP }}>
              {coreToggles.map(toggle => (
                <SettingsRow key={toggle.key} label={toggle.label}>
                  <Box sx={{ width: SETTINGS_CONTROL_WIDTH, display: 'flex', justifyContent: 'flex-end' }}>
                    {toggle.control}
                  </Box>
                </SettingsRow>
              ))}
            </Box>
          )}

          {/* An output-token budget only means something for chat models. Image, video and
            transcription entries carry placeholder context values in the catalog (every Flux and
            gpt-image row is a flat 10000/10000), so the slider would edit a number nothing reads.
            Gated on the catalog's own type rather than isImageModel(), which name-matches a
            hardcoded list. */}
          {modelInfo.type === 'text' && (
            <Box sx={{ p: 0, mb: '28px', opacity: readOnly ? 0.6 : 1 }}>
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '12px',
                }}
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  {/* A control label inside Advanced Settings, not a section heading, so it sits a
                    step below the shared 16px title size. */}
                  <Typography level="body-sm" sx={{ ...commonTextTitleStyles, fontSize: '14px' }}>
                    Max output tokens
                  </Typography>
                  <FieldTooltip
                    ariaLabel="Help: Output tokens"
                    content={FIELD_TOOLTIPS.maxTokensOutput}
                    data-testid="field-tooltip-output-tokens"
                  />
                </Box>
                {/* A read-out, not a field - the slider owns this value. Shown against the model's
                  own ceiling, because without it the slider's fill is unreadable: a full bar is 8K
                  on gemini-2.5-pro and 128K on gpt-5.6-luna. Only the live value is emphasised; the
                  ceiling is fixed per model, so it recedes. */}
                <Typography
                  level="body-sm"
                  sx={{ fontSize: '14px', whiteSpace: 'nowrap' }}
                  data-testid="token-allocation-output"
                >
                  <Box
                    component="span"
                    data-testid="token-allocation-output-value"
                    sx={{ color: readOnly ? 'text.tertiary' : noteColor, fontWeight: 'bold' }}
                  >
                    {formatTokenBudget(outputTokens)}
                  </Box>
                  <Box component="span" sx={{ color: 'text.tertiary', fontWeight: 400 }}>
                    {' / '}
                    {formatTokenBudget(outputCeiling)}
                  </Box>
                </Typography>
              </Box>
              {isOutputAdjustable && (
                <Box sx={{ position: 'relative', width: '100%' }}>
                  {/* No valueLabelDisplay: the bubble is centred on the thumb, so at max value half of
                    it sat past the container's right edge. With overflowY auto the browser resolves
                    overflowX to auto as well, so hovering there produced a horizontal scrollbar
                    across the whole dialog. The read-out above tracks the drag anyway. */}
                  <Slider
                    aria-label="Max output tokens"
                    value={outputTokens}
                    min={MIN_OUTPUT_TOKENS}
                    max={outputCeiling}
                    step={256}
                    onChange={(_, newValue) => {
                      if (typeof newValue === 'number') {
                        setLLM({ max_tokens: newValue });
                      }
                    }}
                    disableSwap
                    sx={{
                      '--Slider-trackSize': '8px',
                      '--Slider-thumbSize': '16px',
                      '--Slider-thumbWidth': '16px',
                      width: '100%',
                      '& .MuiSlider-mark': {
                        display: 'none',
                      },
                      '& .MuiSlider-markLabel': {
                        display: 'none',
                      },
                      // The filled bar carries the value, so it goes inert with everything else -
                      // primary blue on a dimmed row still read as the one live control.
                      '& .MuiSlider-track': {
                        backgroundColor: readOnly ? 'text.tertiary' : 'primary.solidBg',
                      },
                      // No handle while previewing: there is nothing to drag, and a handle reads as
                      // grabbable however it is coloured. The filled bar still shows the value.
                      '& .MuiSlider-thumb': readOnly ? { display: 'none' } : { backgroundColor: 'primary.solidBg' },
                    }}
                  />
                </Box>
              )}
              {/* The effect of the setting, not a second control: the reserved budget is what the
                remainder is left over from, which is also where the context total now lives. */}
              <Typography
                level="body-sm"
                data-testid="token-allocation-input-note"
                // Negative top margin closes the gap left by the Slider's own bottom padding.
                sx={{
                  color: 'text.primary50',
                  fontSize: '12px',
                  lineHeight: 1.4,
                  mt: isOutputAdjustable ? '-12px' : 0,
                }}
              >
                Reserved from the {formatTokenBudget(contextWindow)} token context window, leaving{' '}
                {formatTokenBudget(inputTokens)} for input.
              </Typography>
              {isBelowReasoningFloor && (
                <Typography
                  level="body-sm"
                  color="warning"
                  data-testid="token-allocation-reasoning-floor-warning"
                  sx={{ fontSize: '12px', lineHeight: 1.4 }}
                >
                  Values below {formatTokenBudget(reasoningFloor)} can leave reasoning models with no room to answer,
                  because the reasoning can use the whole budget.
                </Typography>
              )}
            </Box>
          )}

          {/* One column on purpose: at 820px wide, two columns sat unrelated controls side by side
            and neither column's labels lined up with the other's. */}
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'column',
              gap: SETTINGS_ROW_GAP,
              fontSize: '14px',
              opacity: readOnly ? 0.6 : 1,
            }}
          >
            {/* Temperature - disabled for default-sampling models, hidden for others that reject it */}
            {(isDefaultSampling || !NO_TEMPERATURE_MODELS.has(model)) && (
              <SettingsRow
                label="Temperature"
                tooltip={
                  isDefaultSampling
                    ? FIELD_TOOLTIPS.defaultSampling
                    : isFixedTemperature
                      ? FIELD_TOOLTIPS.fixedTemperature
                      : FIELD_TOOLTIPS.temperature
                }
              >
                <Input
                  data-testid="ai-settings-temperature-input"
                  sx={commonInputStyles(mode || 'light')}
                  size="sm"
                  variant="outlined"
                  color="primary"
                  type="number"
                  value={isDefaultSampling ? '' : isFixedTemperature ? 1.0 : temperature}
                  placeholder={isDefaultSampling ? 'Default' : undefined}
                  onChange={handleTemperatureChange}
                  disabled={isDefaultSampling || isFixedTemperature}
                  slotProps={{
                    input: {
                      min: 0,
                      max: 2,
                      step: 0.1,
                    },
                  }}
                />
              </SettingsRow>
            )}

            {!isImageModel(model) && (
              <SettingsRow label="Response History" tooltip={FIELD_TOOLTIPS.responseHistory}>
                <Select
                  value={historyLines}
                  onChange={(_, newValue) => newValue && setHistoryLines(Number(newValue))}
                  indicator={<KeyboardArrowDownIcon />}
                  sx={settingsSelectSx(mode || 'light')}
                  slotProps={SETTINGS_SELECT_SLOT_PROPS}
                >
                  <Option value={1}>1</Option>
                  <Option value={2}>2</Option>
                  <Option value={3}>3</Option>
                  <Option value={5}>5</Option>
                  <Option value={8}>8</Option>
                  <Option value={13}>13</Option>
                  <Option value={21}>21</Option>
                  <Option value={34}>34</Option>
                  <Option value={INFINITE_VALUE}>∞</Option>
                </Select>
              </SettingsRow>
            )}

            {/* Spoken Words - voice replies only exist for chat models. Gated on the catalog's own
              type, like the token allocation above, so video and transcription models are covered
              too; isImageModel() name-matches a hardcoded list and let video models through. */}
            {modelInfo.type === 'text' && (
              <SettingsRow label="Spoken Words" tooltip={FIELD_TOOLTIPS.spokenWords}>
                <Input
                  sx={commonInputStyles(mode || 'light')}
                  size="sm"
                  variant="outlined"
                  color="primary"
                  type="number"
                  value={spokenWords}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                    const value = parseInt(e.target.value);
                    if (!isNaN(value) && value >= 0) {
                      setSpokenWords(value);
                    }
                  }}
                  slotProps={{
                    input: {
                      min: 0,
                      step: 10,
                    },
                  }}
                />
              </SettingsRow>
            )}

            {reasoningEffortOptions.length > 0 && (
              <ReasoningEffortSelector model={model} mode={mode} options={reasoningEffortOptions} readOnly={readOnly} />
            )}
          </Box>
        </Box>

        {/* Image Model Settings, with the Templates panel below */}
        {isImageModel(model) && (
          <>
            {/* Same single column as the text settings above, sharing SettingsRow so labels and
              controls line up across both groups. The old Grid needed `px: 1` to undo its own
              negative margins; a plain column does not. */}
            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: SETTINGS_ROW_GAP,
                mt: SETTINGS_ROW_GAP,
                mb: 2,
                opacity: readOnly ? 0.6 : 1,
              }}
            >
              {imageSettings.map(setting => (
                <SettingsRow key={setting.label} label={setting.label} tooltip={setting.tooltip}>
                  {setting.type === 'select' && (
                    <Select
                      value={setting.value}
                      onChange={(_, newValue) => setting.onChange(newValue)}
                      disabled={setting.disabled}
                      indicator={<KeyboardArrowDownIcon />}
                      sx={settingsSelectSx(mode || 'light')}
                      slotProps={SETTINGS_SELECT_SLOT_PROPS}
                      data-testid={setting.testId}
                    >
                      {setting.options?.map(option => (
                        <Option key={option.value} value={option.value}>
                          {option.label}
                        </Option>
                      ))}
                    </Select>
                  )}
                  {setting.type === 'input' && (
                    <Input
                      sx={commonInputStyles(mode || 'light')}
                      size="sm"
                      variant="outlined"
                      color="primary"
                      value={setting.value}
                      disabled={setting.disabled}
                      {...setting.inputProps}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                        const value = e.target.value === '' ? undefined : parseInt(e.target.value);
                        if (value !== undefined) {
                          setting.onChange(value);
                        }
                      }}
                    />
                  )}
                </SettingsRow>
              ))}
              {isBflImageModel(model) && (
                <>
                  {/* A dropdown, not a slider: `MAX` is a hard cap of 2, so there are only three
                    reachable values. The slider that used to be here was min 0 / max 2 with marks at
                    0/2/4/6, so two of its four labels sat outside the track and could never be
                    selected, and a pair of captions above it advertised a "Creative & Spicy" end that
                    the cap forbids. It also duplicated a number input on the same value. */}
                  <SettingsRow label="Safety Tolerance" tooltip={FIELD_TOOLTIPS.safetyTolerance}>
                    <Select
                      // Clamped both ways, because any value without a matching Option renders the
                      // Select blank. Above MAX is the real case - sessions saved before the cap can
                      // hold up to LEGACY_INPUT_MAX, and the schema clamps them on parse. Below MIN
                      // should be impossible, but a stored value is not something this component
                      // controls, so it is not worth trusting for a one-expression guard.
                      value={Math.min(
                        Math.max(safety_tolerance ?? BFL_SAFETY_TOLERANCE.DEFAULT, BFL_SAFETY_TOLERANCE.MIN),
                        BFL_SAFETY_TOLERANCE.MAX
                      )}
                      onChange={(_, newValue) => newValue !== null && setLLM({ safety_tolerance: newValue })}
                      indicator={<KeyboardArrowDownIcon />}
                      sx={settingsSelectSx(mode || 'light')}
                      slotProps={SETTINGS_SELECT_SLOT_PROPS}
                      data-testid="setting-select-safety-tolerance"
                    >
                      {SAFETY_TOLERANCE_OPTIONS.map(option => (
                        <Option key={option.value} value={option.value}>
                          {option.label}
                        </Option>
                      ))}
                    </Select>
                  </SettingsRow>
                </>
              )}

              {/* Not BFL-only: shown for Gemini (Nano Banana) models too for UI-grouping reasons, but
                disabled there - GeminiImageService deliberately never forwards this to Google's API,
                which rejects the field outright (see `inertImageSettings.ts`). Do not "fix" that by
                re-adding a Gemini enhancePrompt mapping without confirming Google's API accepts it.
                Safety Tolerance above stays BFL-gated - it is a BFL API parameter with no Gemini
                equivalent. Last row on purpose: the only toggle among the dropdowns and inputs, so
                it reads as an addendum rather than interrupting the column of matching controls. */}
              {supportsPromptUpsampling(model) && (
                <SettingsRow
                  label="Prompt Upsampling"
                  tooltip={withInertNote(FIELD_TOOLTIPS.promptEnhancement, ignoresUpsamplingAndSeed(model))}
                >
                  {/* The toggle is narrower than the inputs and selects, so it sits in a box of the
                    shared control width and hugs the right edge - lining up with their right edge
                    rather than floating in the middle of the column. */}
                  <Box sx={{ width: SETTINGS_CONTROL_WIDTH, display: 'flex', justifyContent: 'flex-end' }}>
                    {/* The same toggle the tools list uses, so on/off reads identically everywhere. */}
                    <SquareSlideToggle
                      checked={prompt_upsampling ?? false}
                      onChange={e => setLLM({ prompt_upsampling: e.target.checked })}
                      disabled={ignoresUpsamplingAndSeed(model)}
                      data-testid="setting-toggle-prompt-upsampling"
                    />
                  </Box>
                </SettingsRow>
              )}
            </Box>
            <ImageTemplatePanel />
          </>
        )}
      </Box>

      {/* Bottom padding to match left panel spacing */}
      <Box sx={{ pb: 4 }} />
    </>
  );
};

// Renders the full-width model list. Per-model details open in a separate
// responsive dialog via onViewDetails.
const AISettingsTab: React.FC<{
  model: ModelName;
  handleModelSelection: (model: ModelName) => void;
  onSelectionComplete: () => void;
  modelFilter: 'all' | 'text' | 'image' | 'video';
  handleModelChange: (filter: 'all' | 'text' | 'image' | 'video') => void;
  isMobile: boolean;
  onViewDetails: (model: ModelInfo) => void;
  upgradeSessionId: string | null;
}> = ({
  model,
  handleModelSelection,
  onSelectionComplete,
  modelFilter,
  handleModelChange,
  isMobile,
  onViewDetails,
  upgradeSessionId,
}) => {
  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto',
        // Widen past the modal's 24px padding so the scrollbar rides ~4px from the window
        // edge instead of cutting through the header icons. The content inset comes from
        // ModelSelection's own pr, not from here.
        width: { xs: '100%', sm: 'calc(100% + 20px)' },
        height: '100%',
        ...scrollbarStyles,
        '&::-webkit-scrollbar-track': {
          background: 'transparent',
        },
      }}
    >
      <ModelSelection
        model={model}
        setModel={handleModelSelection}
        onSelectionComplete={onSelectionComplete}
        imageModel={modelFilter === 'image'}
        showAllModels={modelFilter === 'all'}
        modelFilter={modelFilter}
        onModelFilterChange={handleModelChange}
        onSettingsClick={onViewDetails}
        upgradeSessionId={upgradeSessionId}
        stickyHeader={
          !isMobile && (
            <TabIntro
              title="AI Settings"
              description="Choose an AI model, then open its settings to tune it to your needs."
            />
          )
        }
      />
    </Box>
  );
};

const ResearchModeTab: React.FC<{
  researchMode: ResearchModeState;
  setLLM: (updates: Partial<LLMContextProps>) => void;
  addResearchConfiguration: (config: ResearchModeConfiguration) => void;
  updateResearchConfiguration: (id: string, updates: Partial<ResearchModeConfiguration>) => void;
  removeResearchConfiguration: (id: string) => void;
  modelInfoRepo: ModelInfo[] | null;
  model: ModelName;
  temperature: number;
  max_tokens: number;
  top_p: number;
}> = ({
  researchMode,
  setLLM,
  addResearchConfiguration,
  updateResearchConfiguration,
  removeResearchConfiguration,
  modelInfoRepo,
  model,
  temperature,
  max_tokens,
  top_p,
}) => {
  const theme = useTheme();
  const noteColor = theme.palette.mode === 'dark' ? brand[500] : brand[800];

  return (
    <Box
      sx={{
        width: '100%',
        height: '100%',
        px: 0,
      }}
    >
      {/* Research Mode Header */}
      <Box sx={{ mb: 3 }}>
        <Box
          sx={{
            mt: '20px',
            mb: 2,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexDirection: { xs: 'column', md: 'row' },
            gap: { xs: 2, md: 4 },
          }}
        >
          <TabIntro
            title="Research Mode"
            description="Run the same prompt against up to four model/parameter configurations side-by-side. Token usage scales with the number of configurations."
            titleAdornment={
              <ContextHelpButton
                helpId="features/research-mode"
                tooltipText="Learn about Research Mode"
                size="sm"
                sx={HEADER_ICON_BUTTON_SX}
              />
            }
            mt={0}
          />

          <Stack
            direction="row"
            alignItems="center"
            spacing="12px"
            justifyContent={{ xs: 'flex-start', md: 'center' }}
            sx={{
              width: { xs: '100%', md: 'auto' },
              flexShrink: 0,
            }}
          >
            <Typography level="title-sm" sx={{ fontWeight: 'normal', fontSize: '14px', textAlign: 'right' }}>
              Enable
            </Typography>
            <SquareSlideToggle
              checked={researchMode.enabled}
              onChange={e => setLLM({ researchMode: { ...researchMode, enabled: e.target.checked } })}
            />
          </Stack>
        </Box>

        {/* Cost estimation for Research Mode */}
        {researchMode.configurations.length > 0 && researchMode.enabled && (
          <Typography
            level="body-xs"
            data-testid="research-mode-cost-note"
            sx={{
              color: noteColor,
              fontSize: '14px',
              fontWeight: '500',
              mt: 1,
            }}
          >
            This will send your prompt to {researchMode.configurations.length} different models/configurations
            simultaneously. <br />
            Token usage will be approximately {researchMode.configurations.length}x higher than a single request.
          </Typography>
        )}
      </Box>

      {/* Research Mode Configurations */}
      {researchMode.enabled && (
        <Grid container spacing={2}>
          {[0, 1, 2, 3].map(index => {
            const config = researchMode.configurations[index];
            return (
              <Grid key={index} xs={12} md={6}>
                <ResearchConfigPanel
                  index={index}
                  config={config}
                  onUpdate={updates => {
                    if (config) {
                      // If model is being updated, also update the label
                      if (updates.model) {
                        const newModelInfo = modelInfoRepo?.find(m => m.id === updates.model);
                        updates.label = newModelInfo?.name || updates.model;
                      }
                      updateResearchConfiguration(config.id, updates);
                    } else {
                      const selectedModel = (updates.model || model) as ChatModelName;
                      const modelInfo = modelInfoRepo?.find(m => m.id === selectedModel);
                      addResearchConfiguration({
                        id: 'research-config-' + Date.now() + Math.random(),
                        enabled: true,
                        model: selectedModel,
                        parameters: {
                          temperature: temperature,
                          maxTokens: max_tokens,
                          topP: top_p,
                        },
                        label: modelInfo?.name || selectedModel || `Config ${index + 1}`,
                        ...updates,
                      });
                    }
                  }}
                  onRemove={() => config && removeResearchConfiguration(config.id)}
                />
              </Grid>
            );
          })}
        </Grid>
      )}

      {/* Bottom padding */}
      <Box sx={{ pb: 4 }} />
    </Box>
  );
};

export const AdvancedAIModal: React.FC<AdvancedAIModalProps> = ({
  open,
  onClose,
  spokenWords,
  setSpokenWords,
  stream,
  setStream,
  voiceOver,
  onRollDice,
  disabledTools,
}) => {
  const theme = useTheme();
  const mode = theme.palette.mode;
  const isMobile = useIsMobile();

  const [
    activeTab,
    setActiveTab,
    liveAI,
    setLiveAI,
    historyLines,
    setHistoryLines,
    modelDetailsOpen,
    setModelDetailsOpen,
  ] = useAdvancedAISettings(
    useShallow(state => [
      state.activeTab,
      state.setActiveTab,
      state.liveAI,
      state.setLiveAI,
      state.historyLines,
      state.setHistoryLines,
      state.modelDetailsOpen,
      state.setModelDetailsOpen,
    ])
  );

  const { setState: setLLM } = useLLM;
  const researchMode = useLLM(state => state.researchMode);
  const { addResearchConfiguration, removeResearchConfiguration, updateResearchConfiguration } = useLLM(
    useShallow(s => ({
      addResearchConfiguration: s.addResearchConfiguration,
      removeResearchConfiguration: s.removeResearchConfiguration,
      updateResearchConfiguration: s.updateResearchConfiguration,
    }))
  );
  const tools = useLLM(state => state.tools);

  const [
    model,
    temperature,
    max_tokens,
    size,
    quality,
    style,
    safety_tolerance,
    prompt_upsampling,
    seed,
    output_format,
    width,
    height,
    aspect_ratio,
    top_p,
  ] = useLLM(
    useShallow(s => [
      s.model,
      s.temperature,
      s.max_tokens,
      s.size,
      s.quality,
      s.style,
      s.safety_tolerance,
      s.prompt_upsampling,
      s.seed,
      s.output_format,
      s.width,
      s.height,
      s.aspect_ratio,
      s.top_p,
    ])
  );

  const typedModel = model as ModelName;
  const safeTemperature = temperature ?? 0;
  const safeMaxTokens = max_tokens ?? 4096;
  const safeTopP = top_p ?? 1;
  const safePromptUpsampling = prompt_upsampling ?? false;
  const safeSafetyTolerance = safety_tolerance ?? 0;

  const { data: modelInfoRepo } = useModelInfo();
  const modelInfo = useMemo(() => {
    if (!modelInfoRepo || !model) return null;
    return modelInfoRepo.find(m => m.id === model) ?? null;
  }, [model, modelInfoRepo]);

  const { currentSessionId, currentSession } = useSessions();
  // When the platform pays, it picks the admin assistant's model and the server enforces it
  // (ChatCompletionProcess), so the panel shows no picker that would only look like it works.
  const modelLocked = isModelLocked(currentSession, useAdminAssistantPlatformPays());

  const { data: stats, isLoading: metricsLoading } = useModelStats();

  const { settings: userSettings } = useUserSettings();

  const isResearchModeFeatureEnabled = userSettings.experimentalFeatures?.enableResearchMode === true;

  // Model detail dialog. `modelDetailsOpen` is lifted to the shared store so the
  // composer Templates button can open it directly; `detailsModel` (which model's
  // header/metadata to show) stays local. Declared here because everything below keys off it.
  const [detailsModel, setDetailsModel] = useState<ModelInfo | null>(null);

  // The model the details screen is about, versus `model`, which is the session's ACTIVE one.
  // They differ whenever you open a model you have not selected, and every control that
  // describes or configures a model has to follow this one - otherwise the screen shows one
  // model's name over another model's settings.
  const shownModel = (detailsModel?.id ?? model) as ModelName;
  // Previewing: the settings on screen belong to a model that is not running, and they are all
  // shared fields, so editing them would silently reconfigure the active model instead.
  const isPreviewingModel = shownModel !== model;

  // The catalog row for the model on screen. Everything the dialog *describes* - name, description,
  // capability pills, speed, price tier - must read from this rather than from `modelInfo`, which is
  // the active model. Deriving it once is deliberate: speed and price tier were each computed from
  // `modelInfo` and so kept showing the active model's numbers under a previewed model's name.
  const shownModelInfo = detailsModel ?? modelInfo;

  const modelSpeed = getModelSpeedFromStats(shownModelInfo?.id ?? '', stats?.avgResponseTime ?? {});

  const isKontextModel = isKontextImageModel(shownModel);

  const { maxContextWindow, maxTokens } = useMemo(() => {
    if (!modelInfoRepo) return { maxContextWindow: 0, maxTokens: 0 };
    let maxCtx = 0;
    let maxTok = 0;
    modelInfoRepo.forEach(m => {
      if (m.contextWindow > maxCtx) maxCtx = m.contextWindow;
      if (m.max_tokens > maxTok) maxTok = m.max_tokens;
    });
    return { maxContextWindow: maxCtx, maxTokens: maxTok };
  }, [modelInfoRepo]);

  const priceTierInfo: { tier: string; variant: ChipVariant } = shownModelInfo
    ? getModelPriceTier(shownModelInfo)
    : { tier: 'Low', variant: 'green' };

  const handleModelSelection = useCallback(
    (newModel: ModelName): boolean => {
      if (newModel === model) return false;
      const newModelInfo = modelInfoRepo?.find(m => m.id === newModel);
      if (!newModelInfo) return false;
      startTransition(() => {
        setLLM(buildModelSelectionPatch(newModelInfo));
      });
      if (currentSessionId) {
        void updateSessionToServer({ id: currentSessionId, lastUsedModel: newModel }).catch(err =>
          console.error('Failed to persist model selection:', err)
        );
      }
      return true;
    },
    [modelInfoRepo, model, setLLM, currentSessionId]
  );

  const handleTemperatureChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      setLLM({ temperature: parseFloat(event.target.value) });
    },
    [setLLM]
  );

  const [modelFilter, setModelFilter] = useState<'all' | 'text' | 'image' | 'video'>(() =>
    isImageModel(model) ? 'image' : 'text'
  );
  // Auto-switch to the correct tab when the modal opens
  useEffect(() => {
    if (open) {
      setModelFilter(isImageModel(model) ? 'image' : 'text');
    }
  }, [open, model]);
  const handleModelChange = useCallback((value: 'all' | 'text' | 'image' | 'video') => {
    setModelFilter(value);
  }, []);

  const imageSettings = useMemo(
    () => [
      ...(showsImageSizeRow(shownModel)
        ? [
            {
              label: 'Image Size',
              type: 'select' as const,
              value: size || defaultImageSize(shownModel),
              // `model`, not `shownModel`: the panel renders the previewed model's controls, but the
              // dimensions written here are consumed by whichever model actually generates.
              onChange: (value: OpenAIImageSize | null) => value && setLLM(imageSizeUpdate(model, value)),
              options: getAvailableImageSizes(shownModel, size).map(s => ({ value: s, label: s })),
              tooltip: FIELD_TOOLTIPS.imageSize,
              testId: 'model-details-size-select',
            },
          ]
        : []),
      {
        label: 'Quality',
        tooltip: FIELD_TOOLTIPS.imageQuality,
        type: 'select' as const,
        value: quality,
        onChange: (value: OpenAIImageQuality | null) => value && setLLM({ quality: value }),
        options:
          shownModel === ImageModels.GPT_IMAGE_1
            ? [
                { value: 'low', label: 'Low' },
                { value: 'medium', label: 'Medium' },
                { value: 'high', label: 'High' },
              ]
            : [
                { value: 'standard', label: 'Standard' },
                { value: 'hd', label: 'HD' },
              ],
      },
      ...(shownModel !== ImageModels.GPT_IMAGE_1 && !isBflImageModel(shownModel)
        ? [
            {
              label: 'Style',
              type: 'select' as const,
              value: style,
              onChange: (value: OpenAIImageStyle | null) => value && setLLM({ style: value }),
              options: [
                { value: 'vivid', label: 'Vivid' },
                { value: 'natural', label: 'Natural' },
              ],
            },
          ]
        : []),
      {
        label: 'Seed',
        type: 'input' as const,
        value: seed?.toString() ?? '',
        onChange: (value: number | null) => setLLM({ seed: value }),
        tooltip: withInertNote(FIELD_TOOLTIPS.imageSeed, ignoresSeed(shownModel), seedInertNote(shownModel)),
        disabled: ignoresSeed(shownModel),
        inputProps: { type: 'number', placeholder: 'Random' },
      },
      // Width/Height are BFL-specific parameters; GPT Image models use the Image Size dropdown instead
      ...(!isKontextModel && isBflImageModel(shownModel)
        ? [
            {
              label: 'Width',
              type: 'input' as const,
              value: width?.toString() ?? '',
              onChange: (value: number | undefined) => setLLM({ width: value }),
              tooltip: 'Custom width in pixels (BFL models only)',
              inputProps: {
                type: 'number',
                placeholder: 'Auto',
                slotProps: {
                  input: {
                    min: IMAGE_SIZE_CONSTRAINTS.BFL.minWidth,
                    max: IMAGE_SIZE_CONSTRAINTS.BFL.maxWidth,
                    step: IMAGE_SIZE_CONSTRAINTS.BFL.stepSize,
                  },
                },
              },
            },
            {
              label: 'Height',
              type: 'input' as const,
              value: height?.toString() ?? '',
              onChange: (value: number | undefined) => setLLM({ height: value }),
              tooltip: 'Custom height in pixels (BFL models only)',
              inputProps: {
                type: 'number',
                placeholder: 'Auto',
                slotProps: {
                  input: {
                    min: IMAGE_SIZE_CONSTRAINTS.BFL.minHeight,
                    max: IMAGE_SIZE_CONSTRAINTS.BFL.maxHeight,
                    step: IMAGE_SIZE_CONSTRAINTS.BFL.stepSize,
                  },
                },
              },
            },
          ]
        : []),
      {
        label: 'Aspect Ratio',
        type: 'select' as const,
        value: aspect_ratio?.toString() ?? '',
        onChange: (value: string | null) => setLLM({ aspect_ratio: value ? value : undefined }),
        tooltip: withInertNote(FIELD_TOOLTIPS.aspectRatio, ignoresAspectRatio(shownModel), ASPECT_RATIO_INERT_NOTE),
        disabled: ignoresAspectRatio(shownModel),
        options: [
          { value: '', label: 'Auto' },
          { value: '16:9', label: '16:9' },
          { value: '4:3', label: '4:3' },
          { value: '1:1', label: '1:1' },
          { value: '3:4', label: '3:4' },
          { value: '9:16', label: '9:16' },
        ],
      },
      {
        label: 'Output Format',
        type: 'select' as const,
        value: (output_format ?? 'png') as 'jpeg' | 'png',
        onChange: (value: 'jpeg' | 'png' | null) => value && setLLM({ output_format: value }),
        tooltip: withInertNote(
          FIELD_TOOLTIPS.imageOutputFormat,
          ignoresOutputFormat(shownModel),
          OUTPUT_FORMAT_INERT_NOTE
        ),
        disabled: ignoresOutputFormat(shownModel),
        options: [
          { value: 'jpeg', label: 'JPEG' },
          { value: 'png', label: 'PNG' },
        ],
      },
    ],
    [shownModel, model, isKontextModel, size, quality, style, seed, width, height, aspect_ratio, output_format, setLLM]
  );

  const handleViewDetails = (model: ModelInfo) => {
    setSelectionAnnouncement(null);
    setDetailsModel(model);
    setModelDetailsOpen(true);
  };

  const handleDetailsClose = () => {
    setModelDetailsOpen(false);
    setDetailsModel(null);
    setSelectionAnnouncement(null);
  };

  // "Use this model" unmounts itself (it becomes the "Current model" label), so focus moves to the
  // back button rather than falling to <body>, and the persistent status region says what changed.
  const detailsBackButtonRef = useRef<HTMLButtonElement>(null);
  // The count keys the status node so an identical repeat message remounts and is re-announced.
  const [selectionAnnouncement, setSelectionAnnouncement] = useState<{ text: string; count: number } | null>(null);

  // The store flag can be flipped from outside (e.g. the tutorial), which skips handleDetailsClose.
  useEffect(() => {
    if (!modelDetailsOpen) {
      setDetailsModel(null);
      setSelectionAnnouncement(null);
    }
  }, [modelDetailsOpen]);
  const handleUseShownModel = (shown: ModelInfo) => {
    if (handleModelSelection(shown.id)) {
      setSelectionAnnouncement(previous => ({ text: `Now using ${shown.name}`, count: (previous?.count ?? 0) + 1 }));
    }
    detailsBackButtonRef.current?.focus();
  };

  // When opened without a specific model (e.g. the composer Templates button),
  // `detailsModel` is null and the dialog falls back to the active `modelInfo`
  // at render (header + SelectedModelDetails), so it shows the current image
  // settings + templates panel. No effect needed - the fallback does the work.

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <ModalDialog
          data-testid="ai-settings-modal"
          sx={{
            width: isMobile ? '100vw' : 'min(820px, 92vw)',
            height: isMobile ? '100dvh' : '85vh',
            maxWidth: isMobile ? '100vw' : '92vw',
            maxHeight: 'none',
            borderRadius: isMobile ? 0 : undefined,
            margin: isMobile ? 0 : undefined,
            border: isMobile ? 'none' : undefined,
            p: 0,
            overflow: 'hidden',
          }}
        >
          <Sheet
            sx={{
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              padding: '0px',
              height: '100%',
              borderRadius: isMobile ? 0 : undefined,
            }}
          >
            {/* Mobile Header with Back Button and Title */}
            {isMobile && <MobileTopBar title="AI Settings" onClose={onClose} />}
            {/* MAIN CONTENT */}
            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: '0px',
                width: '100%',
                height: '100%',
                // Mobile keeps zero vertical padding: the TabPanel heights below are calc'd
                // against a full-height viewport.
                padding: { xs: '0 16px', sm: '24px' },
              }}
            >
              {/* Close Button and Help */}
              <Box
                sx={{
                  width: '100%',
                  display: { xs: 'none', sm: 'flex' },
                  justifyContent: 'flex-end',
                  alignItems: 'center',
                  gap: '8px',
                  p: 0,
                  height: '28px',
                  position: { sm: 'absolute' },
                  top: { sm: '8px' },
                  right: { sm: '8px' },
                  // Above the sticky model-list header (zIndex 10), which otherwise slides
                  // over these on scroll.
                  zIndex: 20,
                }}
              >
                <ContextHelpButton
                  helpId="features/ai-models"
                  tooltipText="Learn about AI Models"
                  size="sm"
                  sx={HEADER_ICON_BUTTON_SX}
                />
                <IconButton
                  variant="plain"
                  size="sm"
                  data-testid="ai-settings-close-btn"
                  sx={HEADER_ICON_BUTTON_SX}
                  onClick={onClose}
                >
                  <CloseIcon sx={{ fontSize: '16px' }} />
                </IconButton>
              </Box>

              {/* Tabs: AI Settings + Audio always available; Research Mode only when its
                  feature flag is on. Audio-generation defaults are model-independent, so
                  they get their own top-level tab rather than hiding in a per-model panel. */}
              <Tabs
                value={activeTab}
                onChange={(_, newValue) => setActiveTab(newValue as 'ai-settings' | 'research-mode' | 'audio')}
                sx={{
                  width: '100%',
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <TabList
                  sx={theme => ({
                    backgroundColor: 'transparent',
                    borderBottom: `1px solid ${theme.palette.divider}`,
                    // Desktop spacing lives on the title instead, so it scrolls away and the
                    // sticky search row pins right under the tabs. Mobile has no title.
                    mb: { xs: 2, sm: 0 },
                    p: 0,
                    boxShadow: 'none',
                    maxHeight: '32px',
                    height: { sm: '32px' },
                    display: 'flex',
                    gap: '4px',
                    // Tabs inherit `min-block-size: var(--ListItem-minHeight)` (36px at sizeMd),
                    // which would outgrow the 32px bar.
                    '--ListItem-minHeight': '32px',
                    // Mobile scrolls the bar sideways rather than squeezing the labels. Explicit
                    // nowrap because the scroll depends on it, and the scrollbar is hidden: touch
                    // scrolling has no persistent bar, and a visible one inside a 32px strip would
                    // crowd the labels.
                    flexWrap: 'nowrap',
                    overflowX: { xs: 'auto', sm: 'visible' },
                    scrollbarWidth: 'none',
                    '&::-webkit-scrollbar': { display: 'none' },
                    '& .MuiTab-root': {
                      fontSize: '14px',
                      fontWeight: 400,
                      paddingBlock: 0,
                      paddingInline: '12px',
                      color: 'text.primary50',
                      // Never shrink: each tab keeps its label's width and the bar scrolls instead.
                      flex: '0 0 auto',
                      minWidth: 0,
                      whiteSpace: 'nowrap',
                      textAlign: 'center',
                      transition: 'background 0.2s, color 0.2s',
                      // Joy's own :hover rule for the plain variant outranks a bare `&:hover`
                      // here, so the tint has to go through its variant var.
                      '&:not(.Mui-selected)': {
                        '--variant-plainHoverBg': theme.palette.notebooklist.hoverBg,
                        '&:hover': {
                          color: 'text.primary',
                        },
                      },
                      '&.Mui-selected': {
                        color: 'text.primary',
                      },
                    },
                  })}
                >
                  <Tab value="ai-settings">AI Settings</Tab>

                  {isResearchModeFeatureEnabled && <Tab value="research-mode">Research Mode</Tab>}

                  <Tab value="audio" data-testid="ai-settings-audio-tab">
                    Audio
                  </Tab>
                </TabList>

                {/* AI SETTINGS TAB */}
                <TabPanel value="ai-settings" sx={{ p: 0, height: 'calc(100% - 37px)' }}>
                  {activeTab === 'ai-settings' && modelLocked && (
                    <Typography
                      level="body-sm"
                      textColor="text.secondary"
                      sx={{ p: 2 }}
                      data-testid="ai-settings-model-locked"
                    >
                      The admin assistant runs on the model set in the admin AI settings. It cannot be changed here.
                    </Typography>
                  )}
                  {activeTab === 'ai-settings' && !modelLocked && (
                    <AISettingsTab
                      model={typedModel}
                      handleModelSelection={handleModelSelection}
                      onSelectionComplete={onClose}
                      modelFilter={modelFilter}
                      handleModelChange={handleModelChange}
                      isMobile={isMobile}
                      onViewDetails={handleViewDetails}
                      upgradeSessionId={currentSessionId ?? null}
                    />
                  )}
                </TabPanel>

                {/* RESEARCH MODE TAB */}
                {isResearchModeFeatureEnabled && (
                  <TabPanel
                    value="research-mode"
                    sx={{
                      p: 0,
                      overflowY: 'auto',
                      overflowX: 'hidden',
                      height: { xs: 'calc(100dvh - 180px)', sm: 'auto' },
                    }}
                  >
                    {activeTab === 'research-mode' && (
                      <ResearchModeTab
                        researchMode={researchMode}
                        setLLM={setLLM}
                        addResearchConfiguration={addResearchConfiguration}
                        updateResearchConfiguration={updateResearchConfiguration}
                        removeResearchConfiguration={removeResearchConfiguration}
                        modelInfoRepo={modelInfoRepo ?? null}
                        model={typedModel}
                        temperature={safeTemperature}
                        max_tokens={safeMaxTokens}
                        top_p={safeTopP}
                      />
                    )}
                  </TabPanel>
                )}

                {/* AUDIO TAB - model-independent defaults for the in-app audio generator */}
                <TabPanel
                  value="audio"
                  sx={{ p: 0, overflowY: 'auto', overflowX: 'hidden', height: 'calc(100% - 37px)' }}
                >
                  {activeTab === 'audio' && (
                    <Box>
                      <TabIntro
                        title="Audio Generation"
                        description={
                          <>
                            Defaults for both the Studio Speech and Sound effects tabs and the model-callable
                            audio_generation tool in chat.
                          </>
                        }
                      />
                      <Box sx={{ mt: 2 }}>
                        <AudioGenerationSettings />
                      </Box>
                    </Box>
                  )}
                </TabPanel>
              </Tabs>
            </Box>
          </Sheet>
        </ModalDialog>
      </Modal>

      {/* Model detail and settings dialog - responsive: fullscreen on phone, centered dialog on desktop */}
      <Modal
        open={modelDetailsOpen}
        onClose={handleDetailsClose}
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1300,
        }}
      >
        <ModalDialog
          data-testid="model-details-dialog"
          sx={{
            // Matches the model-list modal exactly so the window does not resize when you
            // open a model's settings.
            width: isMobile ? '100vw' : 'min(820px, 92vw)',
            height: isMobile ? '100dvh' : '85vh',
            maxWidth: isMobile ? '100vw' : '92vw',
            maxHeight: isMobile ? '100dvh' : '85vh',
            margin: 0,
            borderRadius: isMobile ? 0 : 'lg',
            padding: 0,
            overflow: 'hidden',
            ...(isMobile ? { position: 'fixed', transform: 'none', top: 0, left: 0 } : {}),
          }}
        >
          <Sheet
            sx={{
              width: '100%',
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              borderRadius: isMobile ? 0 : 'lg',
            }}
          >
            {/* Detail content */}
            <Box
              sx={{
                flex: 1,
                overflowY: 'auto',
                pt: 0,
                px: { xs: 2, sm: 3 },
                pb: { xs: 2, sm: 3 },
                ...scrollbarStyles,
                // Starts the bar below the sticky header, matching the model list where the bar
                // begins under the tabs. Re-states the background because this replaces the track
                // rule scrollbarStyles just spread in rather than merging with it.
                '&::-webkit-scrollbar-track': {
                  background: 'transparent',
                  marginTop: MODEL_DETAILS_HEADER_HEIGHT,
                },
              }}
            >
              <Box
                sx={{
                  position: 'sticky',
                  top: 0,
                  zIndex: 2,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 1,
                  // Breaks out of the container's side padding so the background covers edge to
                  // edge as content scrolls under. Nothing to compensate vertically - the
                  // container has no top padding.
                  mx: { xs: '-16px', sm: '-24px' },
                  px: { xs: '16px', sm: '24px' },
                  // Fixed so the scrollbar track's matching offset stays correct, and so the header
                  // does not shrink when "Use this model" becomes the shorter "Current model".
                  height: MODEL_DETAILS_HEADER_HEIGHT,
                  flexShrink: 0,
                  backgroundColor: 'background.surface',
                  // Same token as the dialog's own outline: ModalDialog carries no explicit
                  // border, so its window edge is Joy's outlined-variant border.
                  borderBottom: '1px solid',
                  borderColor: 'neutral.outlinedBorder',
                }}
              >
                <Button
                  variant="plain"
                  size="sm"
                  data-testid="model-details-back-btn"
                  ref={detailsBackButtonRef}
                  onClick={handleDetailsClose}
                  startDecorator={<ArrowBackIcon sx={{ fontSize: '16px' }} />}
                  sx={{
                    ...HEADER_ICON_BUTTON_SX,
                    '--Button-gap': '4px',
                    // Joy's own plain-variant :hover rule outranks the backgroundColor in
                    // HEADER_ICON_BUTTON_SX, so the fill has to be cleared through its var.
                    '--variant-plainHoverBg': 'transparent',
                    '--variant-plainActiveBg': 'transparent',
                    minHeight: 'auto',
                    px: 0,
                    fontSize: '14px',
                    fontWeight: 400,
                  }}
                >
                  Back to models
                </Button>

                <Box role="status" data-testid="model-selection-status" sx={visuallyHidden}>
                  {selectionAnnouncement && <span key={selectionAnnouncement.count}>{selectionAnnouncement.text}</span>}
                </Box>

                {/* Commit control. Opening this screen no longer selects the model (see
                    ModelSelection's onSettingsClick), so it is a preview until this is pressed -
                    and pressing it deliberately leaves the dialog open so the settings below can
                    be adjusted straight after. */}
                {(() => {
                  const shown = shownModelInfo;
                  if (!shown) return null;
                  if (shown.id === typedModel) {
                    // Tick trails the label here, unlike the cards: this sits at the row's right
                    // edge, so leading with the glyph would leave it floating mid-row.
                    return (
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                        <Typography
                          data-testid="model-current-label"
                          sx={{ color: 'text.primary', fontSize: '14px', fontWeight: 400 }}
                        >
                          Current model
                        </Typography>
                        <SelectedCheckIcon />
                      </Box>
                    );
                  }
                  return (
                    <Button
                      variant="solid"
                      color="primary"
                      size="sm"
                      data-testid="model-use-btn"
                      disabled={shown.disabled}
                      onClick={() => handleUseShownModel(shown)}
                      sx={{ fontSize: '14px', fontWeight: 400, flexShrink: 0 }}
                    >
                      Use this model
                    </Button>
                  );
                })()}
              </Box>

              <Box sx={{ mt: '24px' }}>
                {(() => {
                  const shown = shownModelInfo;
                  if (!shown) return null;
                  const showNew = isNewModel(shown);
                  const showBedrock = shown.backend === ModelBackend.Bedrock;
                  if (!showNew && !showBedrock) return null;
                  return (
                    <Box sx={{ display: 'flex', gap: '4px', mb: '8px' }}>
                      {showNew && (
                        <CornerBadge
                          testId={`model-new-badge-${shown.id}`}
                          label="New"
                          tooltip="Released in the last 3 months"
                          background={NEW_BADGE_BG}
                        />
                      )}
                      {showBedrock && (
                        <CornerBadge
                          testId={`bedrock-badge-${shown.id}`}
                          label="AWS Bedrock"
                          tooltip="Hosted on AWS Bedrock, not the provider's own API"
                          background={BEDROCK_BADGE_BG}
                        />
                      )}
                    </Box>
                  );
                })()}

                <TabIntro title={shownModelInfo?.name ?? ''} description={shownModelInfo?.description} mt={0} />
              </Box>

              {/* Selected Model Details */}
              <SelectedModelDetails
                modelInfo={shownModelInfo}
                // The previewed model, not the session's active one: every gate inside keys off
                // this, so the screen shows the control set belonging to the model it names.
                model={shownModel}
                readOnly={isPreviewingModel}
                setLLM={setLLM}
                setSpokenWords={setSpokenWords}
                historyLines={historyLines}
                setHistoryLines={setHistoryLines}
                isImageModel={isImageModel}
                isKontextModel={isKontextModel}
                priceTierInfo={priceTierInfo}
                maxTokens={maxTokens}
                maxContextWindow={maxContextWindow}
                getPriceTierTooltip={getPriceTierTooltip}
                metricsLoading={metricsLoading}
                modelSpeed={modelSpeed}
                getModelSpeedVariant={getModelSpeedVariant}
                getModelSpeedTooltip={getModelSpeedTooltip}
                INFINITE_VALUE={INFINITE_VALUE}
                BFL_SAFETY_TOLERANCE={BFL_SAFETY_TOLERANCE}
                ImageModels={ImageModels}
                tools={tools}
                onRollDice={onRollDice}
                disabledTools={disabledTools}
                isMobile={isMobile}
                max_tokens={safeMaxTokens}
                temperature={safeTemperature}
                handleTemperatureChange={handleTemperatureChange}
                spokenWords={spokenWords}
                liveAI={liveAI}
                setLiveAI={setLiveAI}
                stream={stream}
                setStream={setStream}
                voiceOver={voiceOver}
                imageSettings={imageSettings}
                prompt_upsampling={safePromptUpsampling}
                safety_tolerance={safeSafetyTolerance}
                commonTextTitleStyles={commonTextTitleStyles}
                commonInputStyles={commonInputStyles}
                mode={mode}
              />
            </Box>
          </Sheet>
        </ModalDialog>
      </Modal>
    </>
  );
};
