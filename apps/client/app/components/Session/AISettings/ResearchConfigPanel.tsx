import { FC, useState } from 'react';
import {
  Box,
  Card,
  Typography,
  Button,
  DialogTitle,
  Input,
  IconButton,
  Modal,
  ModalClose,
  ModalDialog,
  Stack,
  Divider,
  Tooltip,
} from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import KeyboardArrowDown from '@mui/icons-material/KeyboardArrowDown';
import { ResearchModeConfiguration } from '@client/app/types/ResearchMode';
import { ChatModelName, NO_TEMPERATURE_MODELS, type ModelInfo } from '@bike4mind/common';
import { useAccessibleModels } from '@client/app/hooks/useAccessibleModels';
import { useAdminSettings } from '@client/app/contexts/AdminSettingsContext';
import { sortModelsForPicker } from '@client/app/utils/modelRanking';
import { dedupeModelsForPicker } from '@client/app/utils/pickerModelDedupe';
import { resolveRecommendedModelIds } from '@client/app/utils/recommendedModels';
import FieldTooltip from '@client/app/components/help/FieldTooltip';
import { FIELD_TOOLTIPS } from '@client/app/components/help/fieldTooltips';
import { usesDefaultSampling } from '@client/app/utils/samplingParams';
import ModelSelection from '../ModelSelection';

interface ResearchConfigPanelProps {
  index: number;
  config?: ResearchModeConfiguration;
  onUpdate: (updates: Partial<ResearchModeConfiguration>) => void;
  onRemove: () => void;
}

const inputStyles = {
  fontSize: '14px',
  width: '100%',
  '& input[type=number]::-webkit-inner-spin-button, & input[type=number]::-webkit-outer-spin-button': {
    opacity: 1,
    marginRight: '-1px',
  },
} as const;

// Stacked label + full-width number input. Stacking (rather than a space-between
// row with a fixed-width input) keeps the fields legible in the narrow 4-across
// Research Mode grid, where the previous hardcoded input width left no room for
// the label and caused label/value collisions (e.g. "Tempera", "Contex400,000").
const ParameterField: FC<{
  testId: string;
  label: string;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step: number;
  parse?: (raw: string) => number;
  // Set when the selected model ignores the field: shown disabled and empty, with this explanation.
  defaultSamplingHint?: string;
}> = ({ testId, label, value, onChange, min, max, step, parse = parseFloat, defaultSamplingHint }) => (
  <Box data-testid={testId} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
      <Typography level="body-xs" sx={{ color: 'text.primary50', fontSize: '14px' }}>
        {label}
      </Typography>
      {defaultSamplingHint && (
        <FieldTooltip ariaLabel={`Help: ${label}`} content={defaultSamplingHint} data-testid={`${testId}-tooltip`} />
      )}
    </Box>
    <Input
      size="sm"
      type="number"
      value={defaultSamplingHint ? '' : value}
      placeholder={defaultSamplingHint ? 'Default' : undefined}
      disabled={!!defaultSamplingHint}
      // Clearing the field yields parseFloat('')/parseInt('') -> NaN; drop it so
      // NaN never lands in config.parameters (and never feeds a controlled input).
      onChange={e => {
        const next = parse(e.target.value);
        if (Number.isNaN(next)) return;
        onChange(next);
      }}
      slotProps={{ input: { 'aria-label': label, min, max, step, style: { textAlign: 'center' } } }}
      sx={inputStyles}
    />
  </Box>
);

// Superseded models are considered only when no current one is available.
const pickDefaultModel = (models: ModelInfo[], recommendedIds: string[]): ModelInfo | undefined => {
  // Same dedupe as the picker, so a route it hides is never the default. Also drops disabled models.
  const enabled = dedupeModelsForPicker(models, new Set(recommendedIds), '');
  const current = enabled.filter(m => !m.isSuperseded);
  const candidates = current.length > 0 ? current : enabled;
  const recommended = recommendedIds.map(id => candidates.find(m => m.id === id)).find(Boolean);
  return recommended ?? sortModelsForPicker(candidates)[0];
};

export const ResearchConfigPanel: FC<ResearchConfigPanelProps> = ({ index, config, onUpdate, onRemove }) => {
  const { accessibleTextModels } = useAccessibleModels();
  const { getSetting, getSettingObject } = useAdminSettings();
  const [pickerOpen, setPickerOpen] = useState(false);
  const isEmpty = !config;

  // Use accessible text models only (filtered by user role/permissions)
  const textModels = accessibleTextModels || [];

  const defaultModel = pickDefaultModel(
    textModels,
    resolveRecommendedModelIds(getSettingObject<string[]>('recommendedModelIds', []), getSetting('DefaultAPIModel'))
  );

  // A retired model is missing from textModels, so fall back to what the saved slot knows.
  const selectedModel = config ? textModels.find(m => m.id === config.model) : undefined;
  const modelName = selectedModel?.name ?? config?.label ?? config?.model ?? '';

  // Matches the gating in AdvancedAIModal: default-sampling models show Temperature and Top P
  // disabled; other NO_TEMPERATURE_MODELS hide them. Max Tokens is supported by every model.
  const supportsSamplingParams = config ? !NO_TEMPERATURE_MODELS.has(config.model) : true;
  const defaultSamplingHint = usesDefaultSampling(selectedModel) ? FIELD_TOOLTIPS.defaultSamplingWithTopP : undefined;
  const showsTemperatureAndTopP = supportsSamplingParams || !!defaultSamplingHint;

  return (
    <Card
      variant={'soft'}
      sx={{
        p: 2,
        height: '100%',
        backgroundColor: isEmpty ? 'transparent' : 'primary.softBg',
        border: '1px solid',
        borderColor: 'border.light',
        flex: 1,
      }}
    >
      {isEmpty ? (
        <Box
          sx={{
            textAlign: 'center',
            py: 3,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            flex: 1,
          }}
        >
          <Typography level="body-sm" sx={{ color: 'neutral.500', mb: 1, fontSize: '16px' }}>
            Configuration {index + 1}
          </Typography>
          <Button
            size="sm"
            variant="soft"
            onClick={() =>
              onUpdate({
                enabled: true,
                // Cast is safe today: the catalog has no row for the dated snapshots supportedChatModels
                // excludes, so they never reach textModels. Add a supportedChatModels.safeParse here if one is added.
                // With no model, omit the key: the parent spreads this over the chat's current model.
                ...(defaultModel && { model: defaultModel.id as ChatModelName }),
                parameters: {
                  temperature: 0.7,
                  maxTokens: 4096,
                },
              })
            }
            sx={{
              width: '80px',
              fontWeight: '400',
              border: '1px solid',
              borderColor: 'border.light',
              borderRadius: '8px',
              backgroundColor: 'background.body',
              color: 'text.primary',
              '&:hover': {
                backgroundColor: 'primary.softBg',
              },
            }}
          >
            + Add
          </Button>
        </Box>
      ) : (
        <>
          {/* Model picker */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 2 }}>
            {/* The button can clip a long name, so the Tooltip carries it in full. */}
            <Tooltip title={modelName} placement="top" sx={{ maxWidth: 320 }}>
              <Button
                data-testid="research-model-select"
                variant="outlined"
                color="neutral"
                size="sm"
                aria-haspopup="dialog"
                aria-label={`Model: ${modelName}`}
                onClick={() => setPickerOpen(true)}
                endDecorator={<KeyboardArrowDown sx={{ color: 'text.primary', fontSize: '12px' }} />}
                sx={{
                  fontSize: '14px',
                  fontWeight: 'normal',
                  justifyContent: 'space-between',
                  // minWidth: 0 lets the button shrink so the close button beside it stays in-bounds.
                  minWidth: 0,
                  flex: 1,
                }}
              >
                <Box
                  component="span"
                  sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {modelName}
                </Box>
              </Button>
            </Tooltip>

            {/* Close button */}
            <IconButton
              size="sm"
              onClick={onRemove}
              sx={{
                flexShrink: 0,
                color: 'neutral.500',
                '&:hover': { color: 'danger.500' },
                border: '1px solid',
                borderColor: 'border.light',
              }}
            >
              <CloseIcon sx={{ fontSize: '18px' }} />
            </IconButton>
          </Box>

          {pickerOpen && (
            <Modal
              open
              onClose={() => setPickerOpen(false)}
              sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <ModalDialog
                data-testid="research-model-modal"
                sx={{
                  width: 'min(820px, 92vw)',
                  height: '85vh',
                  maxWidth: '92vw',
                  maxHeight: 'none',
                  p: 0,
                  overflow: 'hidden',
                }}
              >
                <ModalClose data-testid="research-model-close" />
                <Box sx={{ overflowY: 'auto', height: '100%', p: 3 }}>
                  <ModelSelection
                    model={config.model}
                    setModel={id => onUpdate({ model: id as ChatModelName })}
                    onSelectionComplete={() => setPickerOpen(false)}
                    imageModel={false}
                    modelFilter="text"
                    hideManageModels
                    stickyHeader={
                      <DialogTitle level="title-md" sx={{ pr: 5, pb: 1 }}>
                        Configuration {index + 1} model
                      </DialogTitle>
                    }
                  />
                </Box>
              </ModalDialog>
            </Modal>
          )}

          <Stack spacing={3}>
            {/* Context and Max Output */}
            {config.model && textModels && (
              <Box>
                {(() => {
                  const modelInfo = textModels.find(m => m.id === config.model);
                  if (!modelInfo) return null;

                  return (
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, alignItems: 'baseline' }}>
                        <Typography level="body-xs" sx={{ color: 'text.primary50', fontSize: '14px', flexShrink: 0 }}>
                          Context:
                        </Typography>
                        <Typography
                          level="body-xs"
                          sx={{ color: 'text.primary', fontSize: '14px', textAlign: 'right', minWidth: 0 }}
                        >
                          {modelInfo.contextWindow?.toLocaleString() || 'Unknown'} tokens
                        </Typography>
                      </Box>
                      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, alignItems: 'baseline' }}>
                        <Typography level="body-xs" sx={{ color: 'text.primary50', fontSize: '14px', flexShrink: 0 }}>
                          Max Output:
                        </Typography>
                        <Typography
                          level="body-xs"
                          sx={{ color: 'text.primary', fontSize: '14px', textAlign: 'right', minWidth: 0 }}
                        >
                          {modelInfo.max_tokens?.toLocaleString() || 'Unknown'} tokens
                        </Typography>
                      </Box>
                    </Box>
                  );
                })()}
              </Box>
            )}

            {config.model && (
              <>
                <Divider
                  sx={{
                    backgroundColor: 'border.light',
                    opacity: 0.7,
                    width: '100%',
                    px: 4,
                    height: '1px',
                    mx: 'auto',
                  }}
                />

                {/* Parameters */}
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
                  {showsTemperatureAndTopP && (
                    <ParameterField
                      testId="research-param-temperature"
                      label="Temperature"
                      value={config.parameters.temperature ?? 0.7}
                      onChange={temperature => onUpdate({ parameters: { ...config.parameters, temperature } })}
                      min={0}
                      max={2}
                      step={0.1}
                      defaultSamplingHint={defaultSamplingHint}
                    />
                  )}

                  <ParameterField
                    testId="research-param-max-tokens"
                    label="Max Tokens"
                    value={config.parameters.maxTokens ?? 4096}
                    onChange={maxTokens => onUpdate({ parameters: { ...config.parameters, maxTokens } })}
                    min={1}
                    max={128000}
                    step={1024}
                    parse={raw => parseInt(raw, 10)}
                  />

                  {showsTemperatureAndTopP && (
                    <ParameterField
                      testId="research-param-top-p"
                      label="Top P (0-1)"
                      value={config.parameters.topP ?? 1}
                      onChange={topP => onUpdate({ parameters: { ...config.parameters, topP } })}
                      min={0}
                      max={1}
                      step={0.1}
                      defaultSamplingHint={defaultSamplingHint}
                    />
                  )}

                  {supportsSamplingParams && (
                    <ParameterField
                      testId="research-param-frequency-penalty"
                      label="Frequency penalty (-2 to 2)"
                      value={config.parameters.frequencyPenalty ?? 0}
                      onChange={frequencyPenalty =>
                        onUpdate({ parameters: { ...config.parameters, frequencyPenalty } })
                      }
                      min={-2}
                      max={2}
                      step={0.1}
                    />
                  )}
                </Box>
              </>
            )}
          </Stack>
        </>
      )}
    </Card>
  );
};
