import { useDialogRequestScope } from '../useDialogRequestScope';
import { useMemo, useState } from 'react';
import { Alert, Autocomplete, Box, Button, FormControl, FormLabel, Input, Stack, Typography } from '@mui/joy';
import { getPriceMargin, hasZeroTierBesideHigher, type IModelPriceTier } from '@bike4mind/common';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';
import { LOOKUP_TRUNCATED_NOTICE, useAdminModelsOfType } from '@client/app/hooks/data/adminModels';
import {
  RATE_FIELDS,
  RATE_LABELS,
  UNIT_FIELD_SUFFIX,
  VOICE_REQUIRED_FIELDS,
  apiErrorMessage,
  bandConfirmToken,
  formatRate,
  markedUpRate,
  toDisplayedRate,
  toStoredRate,
  voiceRateProblem,
  type RateField,
} from '../../CreditAnalysis/components/ModelPricingCatalog';
import { ActionDialog } from '../../shared';
import { TOP_TIER_KEY, fromStoredPricing, rangePreview, toUpperBoundPricing } from './priceTiers';

const REASON_PRESETS = ['Provider published price list', 'Matches the provider invoice', 'New model, price confirmed'];
/** POST /api/admin/model-prices takes any non-blank note, the same rule as the table's Reprice. */
const NOTE_MIN_LENGTH = 1;
const REQUIRED_FIELDS: readonly RateField[] = ['input', 'output'];
const UNIT = 'per_token';

type Rates = Partial<Record<RateField, string>>;
/** `threshold` is the "Above N tokens" entry; the base tier (index 0) has none. */
type TierDraft = { threshold: string; rates: Rates };
type StoredPricing = Record<string, IModelPriceTier>;

const isRate = (raw: string | undefined) =>
  raw !== undefined && raw.trim() !== '' && Number(raw) >= 0 && Number.isFinite(Number(raw));

const ratesToStored = (rates: Rates) => {
  const entry: Record<string, number> = {};
  for (const field of RATE_FIELDS) {
    const raw = rates[field]?.trim();
    if (raw) entry[field] = toStoredRate(UNIT, Number(raw));
  }
  return entry;
};

/**
 * The drafts as the stored pricing map the API takes (inclusive upper-bound keys, see toUpperBoundPricing); blank
 * optional rates are left out. `singleKey` keys a single-tier price: 0, unless the seed already keys it elsewhere;
 * `topKey` overrides the last tier's key.
 */
export const toPricing = (tiers: TierDraft[], contextWindow?: number, singleKey = 0, topKey?: number) =>
  toUpperBoundPricing(
    tiers.map((tier, i) => ({ ...(i > 0 ? { above: Number(tier.threshold) } : {}), rates: ratesToStored(tier.rates) })),
    contextWindow,
    singleKey,
    topKey
  );

/** The build literal's top key when the drafted boundaries equal its lower keys, so an unchanged ladder re-saves as is. */
export const literalTopKey = (tiers: TierDraft[], literalKeys: number[]): number | undefined => {
  const sorted = [...literalKeys].sort((a, b) => a - b);
  if (sorted.length < 2 || sorted.length !== tiers.length) return undefined;
  const boundaries = tiers.slice(1).map(tier => Number(tier.threshold));
  return boundaries.every((above, i) => above === sorted[i]) ? sorted[sorted.length - 1] : undefined;
};

/** Drafts for a stored price (a row in force or the build's literal), and whether its keys were read as lower bounds. */
export const draftsFromPricing = (pricing: StoredPricing): { tiers: TierDraft[]; legacy: boolean } => {
  const { tiers, legacy } = fromStoredPricing(pricing);
  return {
    legacy,
    tiers: tiers.map(tier => {
      const rates: Rates = {};
      for (const field of RATE_FIELDS) {
        const value = tier.rates[field];
        if (value !== undefined) rates[field] = String(toDisplayedRate(UNIT, value));
      }
      return { threshold: tier.above === undefined ? '' : String(tier.above), rates };
    }),
  };
};

const BLANK_TIERS: TierDraft[] = [{ threshold: '', rates: {} }];

const previewTier = (tier: IModelPriceTier) =>
  `${formatRate(UNIT, tier.input)} in / ${formatRate(UNIT, tier.output)} out per 1M`;

/** The resolved ranges for valid drafts, as the server will bill them (via pricingTierForTokens). */
export const tierPreview = (tiers: TierDraft[], contextWindow?: number): string =>
  rangePreview(toPricing(tiers, contextWindow) as StoredPricing, previewTier);

/** Why the tier drafts cannot be sent yet, or null. */
export const draftProblem = (tiers: TierDraft[], voice: boolean): string | null => {
  let previous = 0;
  for (const [index, tier] of tiers.entries()) {
    if (index > 0) {
      const raw = tier.threshold.trim();
      if (!/^\d+$/.test(raw)) return 'Enter the whole token count each added tier starts above.';
      const above = Number(raw);
      if (above <= previous) return 'Each tier must start above the previous one.';
      if (above >= TOP_TIER_KEY) return `Tiers start below ${TOP_TIER_KEY.toLocaleString('en-US')} tokens.`;
      previous = above;
    }
    if (!REQUIRED_FIELDS.every(field => isRate(tier.rates[field]))) return 'Enter input and output rates of 0 or more.';
    const optionalBad = RATE_FIELDS.some(field => {
      const raw = tier.rates[field]?.trim();
      return !REQUIRED_FIELDS.includes(field) && raw !== undefined && raw !== '' && !isRate(raw);
    });
    if (optionalBad) return 'Rates must be numbers of 0 or more.';
  }
  // Mirrors the API's refusal: no tier with an input or output rate above 0 would settle every call free.
  if (!tiers.some(tier => Number(tier.rates.input) > 0 || Number(tier.rates.output) > 0)) {
    return 'Enter an input or output rate above 0: a price of 0 everywhere makes every call free.';
  }
  return voice ? voiceRateProblem(toPricing(tiers)) : null;
};

type AddPriceDialogProps = {
  onClose: () => void;
  /** A model id from the page's filter; preselected when this dialog can price it. */
  presetModelId?: string;
  onAdded: () => void;
};

/**
 * First per-token price for a model whose price rows bill (text and realtime-voice; see
 * b4m-core/common/src/modelPriceCatalog.ts), with its tiers and the markup preview.
 */
export function AddPriceDialog({ onClose, presetModelId, onAdded }: AddPriceDialogProps) {
  const captureRequest = useDialogRequestScope(presetModelId ?? 'new-price');
  const text = useAdminModelsOfType('text');
  const voice = useAdminModelsOfType('realtime-voice');
  const models = {
    isLoading: text.isLoading || voice.isLoading,
    isError: text.isError || voice.isError,
    truncated: !!text.data?.truncated || !!voice.data?.truncated,
  };
  // A model with a price row in force (`price.source === 'row'`) is repriced from the table, not here. The API
  // takes a first voice price only for a model the build prices (a seed entry), so voice needs `source === 'build'`.
  const voiceIds = useMemo(
    () => new Set((voice.data?.rows ?? []).filter(model => model.price?.source === 'build').map(model => model.id)),
    [voice.data]
  );
  // A row keyed 0 beside higher tiers bills wrongly and cannot be edited in place (the API refuses that shape), so
  // it is corrected here: the same pick lists it, prefilled as lower bounds.
  const ids = useMemo(
    () => [
      ...(text.data?.rows ?? [])
        .filter(model => model.price?.source !== 'row' || hasZeroTierBesideHigher(Object.keys(model.price.pricing)))
        .map(model => model.id),
      ...voiceIds,
    ],
    [text.data, voiceIds]
  );
  const [picked, setPicked] = useState<string | null>(null);
  const modelId = picked ?? (presetModelId && ids.includes(presetModelId) ? presetModelId : null);
  const modelRow = useMemo(
    () => [...(text.data?.rows ?? []), ...(voice.data?.rows ?? [])].find(model => model.id === modelId),
    [text.data, voice.data, modelId]
  );
  const prefill = useMemo(
    () =>
      modelRow?.price && Object.keys(modelRow.price.pricing).length > 0
        ? draftsFromPricing(modelRow.price.pricing)
        : null,
    [modelRow]
  );
  // null until the admin edits; then the drafts are theirs and a model change starts over from that model's price.
  const [edited, setEdited] = useState<{ modelId: string | null; tiers: TierDraft[] } | null>(null);
  // Rates typed before a model is picked survive picking one with no price to prefill.
  const tiers =
    edited && (edited.modelId === modelId || (edited.modelId === null && !prefill))
      ? edited.tiers
      : (prefill?.tiers ?? BLANK_TIERS);
  const [error, setError] = useState<string | null>(null);
  const [confirmToken, setConfirmToken] = useState<string | null>(null);

  const edit = (update: (current: TierDraft[]) => TierDraft[]) => {
    setConfirmToken(null);
    setEdited({ modelId, tiers: update(tiers) });
  };
  const contextWindow = modelRow?.contextWindow;
  // A seed keyed at one non-zero key (the model's context window) keeps it, so the ladder check stays quiet.
  const buildKeys = modelRow?.price?.source === 'build' ? Object.keys(modelRow.price.pricing).map(Number) : [];
  const singleKey = buildKeys.length === 1 ? buildKeys[0] : 0;
  const setRate = (index: number, field: RateField, value: string) =>
    edit(current =>
      current.map((tier, i) => (i === index ? { ...tier, rates: { ...tier.rates, [field]: value } } : tier))
    );

  const isVoice = modelId !== null && voiceIds.has(modelId);
  const draftError = draftProblem(tiers, isVoice);
  const blockedReason = !modelId ? 'Choose a model.' : draftError;
  const peakShare = modelRow?.offPeakMultiplier;

  const submit = async (reason: string) => {
    const isCurrent = captureRequest();
    if (!modelId) return;
    const pricing = toPricing(tiers, contextWindow, singleKey, literalTopKey(tiers, buildKeys));
    setError(null);
    try {
      await api.post('/api/admin/model-prices', {
        modelId,
        unit: UNIT,
        pricing,
        note: reason,
        ...(confirmToken ? { confirm: confirmToken } : {}),
      });
    } catch (err) {
      if (!isCurrent()) return;
      setError(apiErrorMessage(err, 'Adding the price failed'));
      setConfirmToken(bandConfirmToken(err));
      return;
    }
    onAdded();
    if (!isCurrent()) return;
    toast.success('Price saved. Open pickers update within about 15 seconds.');
    onClose();
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Add price"
      description="A price row for a model that has none, or a corrected one for a row whose tiers were keyed as lower bounds. Provider cost in USD per 1M tokens, as the provider publishes it; it takes effect immediately."
      reasonPresets={REASON_PRESETS}
      reasonMinLength={NOTE_MIN_LENGTH}
      confirmLabel={confirmToken ? 'Apply anyway' : 'Add price'}
      tone={confirmToken ? 'danger' : 'neutral'}
      blockedReason={blockedReason}
      onConfirm={submit}
      data-testid="add-price-dialog"
    >
      <FormControl required>
        <FormLabel>Model</FormLabel>
        <Autocomplete
          options={ids}
          value={modelId}
          loading={models.isLoading}
          onChange={(_, value) => {
            setConfirmToken(null);
            setPicked(value);
          }}
          placeholder="Search models"
          slotProps={{ input: { 'data-testid': 'add-price-model-input' } }}
        />
        {models.isError && (
          <Typography level="body-xs" color="danger">
            The model list failed to load.
          </Typography>
        )}
        {models.truncated && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }} data-testid="add-price-model-truncated">
            {LOOKUP_TRUNCATED_NOTICE}
          </Typography>
        )}
      </FormControl>
      {prefill?.legacy && (
        <Alert color="warning" size="sm" data-testid="add-price-legacy-note">
          The price in force bills each range at the next tier up, because its tiers were keyed as lower bounds. The
          tiers below are read that way; saving corrects it.
        </Alert>
      )}
      {peakShare !== undefined && (
        <Typography level="body-sm" color="warning" data-testid="add-price-peak-help">
          Enter the peak rate. This model bills {Math.round((1 - peakShare) * 100)}% less outside its peak hours, so an
          off-peak rate entered here would be discounted twice.
        </Typography>
      )}
      <Stack gap={2}>
        {tiers.map((tier, index) => (
          <Box key={index} data-testid={`add-price-tier-${index}`}>
            <Stack direction="row" alignItems="flex-end" gap={1} flexWrap="wrap" sx={{ mb: 1 }}>
              {index === 0 ? (
                <Typography level="title-sm" data-testid="add-price-base-label">
                  Base rate
                </Typography>
              ) : (
                <FormControl sx={{ width: 200 }}>
                  <FormLabel>Above N tokens</FormLabel>
                  <Input
                    size="sm"
                    value={tier.threshold}
                    placeholder="e.g. 272000"
                    onChange={event =>
                      edit(current =>
                        current.map((t, i) => (i === index ? { ...t, threshold: event.target.value } : t))
                      )
                    }
                    slotProps={{ input: { inputMode: 'numeric', 'data-testid': `add-price-threshold-${index}` } }}
                  />
                </FormControl>
              )}
              {index > 0 && (
                <Button
                  size="sm"
                  variant="plain"
                  color="neutral"
                  onClick={() => edit(current => current.filter((_, i) => i !== index))}
                  data-testid={`add-price-remove-tier-${index}`}
                >
                  Remove tier
                </Button>
              )}
            </Stack>
            <Stack direction="row" gap={1} flexWrap="wrap" useFlexGap>
              {RATE_FIELDS.map(field => (
                <FormControl
                  key={field}
                  required={
                    REQUIRED_FIELDS.includes(field) || (isVoice && index === 0 && VOICE_REQUIRED_FIELDS.includes(field))
                  }
                  sx={{ width: 130 }}
                >
                  <FormLabel>
                    {RATE_LABELS[field]} {UNIT_FIELD_SUFFIX[UNIT]}
                  </FormLabel>
                  <Input
                    size="sm"
                    value={tier.rates[field] ?? ''}
                    onChange={event => setRate(index, field, event.target.value)}
                    slotProps={{ input: { inputMode: 'decimal', 'data-testid': `add-price-rate-${index}-${field}` } }}
                  />
                </FormControl>
              ))}
            </Stack>
            <Typography level="body-xs" sx={{ mt: 0.5 }} data-testid={`add-price-markup-${index}`}>
              At the published {getPriceMargin()}x markup a user pays about {markedUpRate(tier.rates.input)} in /{' '}
              {markedUpRate(tier.rates.output)} out per 1M tokens. Entered rates stay raw cost.
            </Typography>
          </Box>
        ))}
        <Box>
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => edit(current => [...current, { threshold: '', rates: {} }])}
            data-testid="add-price-add-tier-btn"
          >
            Add tier
          </Button>
        </Box>
        {draftError === null && (
          <Typography level="body-sm" data-testid="add-price-preview">
            {tierPreview(tiers, contextWindow)}
          </Typography>
        )}
      </Stack>
      {error && (
        <Alert color="danger" size="sm" sx={{ whiteSpace: 'pre-line' }} data-testid="add-price-error">
          {error}
        </Alert>
      )}
    </ActionDialog>
  );
}
