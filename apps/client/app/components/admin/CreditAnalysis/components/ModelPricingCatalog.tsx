import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Drawer,
  FormControl,
  FormLabel,
  IconButton,
  Input,
  Sheet,
  Stack,
  Textarea,
  Typography,
} from '@mui/joy';
import RefreshIcon from '@mui/icons-material/Refresh';
import EditIcon from '@mui/icons-material/Edit';
import HistoryIcon from '@mui/icons-material/History';
import ReplayIcon from '@mui/icons-material/Replay';
// getPriceMargin is read-only here: markup is applied when calls settle, so it
// informs the editor's derived line and never reaches a stored rate.
import {
  PRICE_ROW_BILLED_MODEL_TYPES,
  billableRealtimeVoiceTier,
  getPriceMargin,
  hasZeroTierBesideHigher,
  type IModelPriceTier,
} from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { rangeLabelForKey, rangeLabels } from '../../Models/Prices/priceTiers';
import { useModelIndex } from '../../Models/Discovery/useModelIndex';
import { ModelWriteAction } from '../../Models/ModelWriteAction';
import { AdminDialog, AdminPageHeader, DataTable, EmptyState, ErrorState, FilterBar, UpdatingBar } from '../../shared';

/** Wire shape of a catalog row (dates arrive as ISO strings). */
interface PriceRow {
  modelId: string;
  unit: string;
  pricing: Record<string, IModelPriceTier>;
  effectiveFrom: string;
  note?: string;
  repricedBy?: string;
}

// Mirrors SEED_NOTE in @bike4mind/database (a server-only package; importing
// it here would pull mongoose into the client bundle). Pinned by a test there.
const SEED_NOTE = 'adapter-seed';
const isSeedRow = (row: PriceRow) => row.note === SEED_NOTE;

// Mirrors DISCOVERY_PRICE_NOTE_PREFIX in @bike4mind/common; discovery stamps
// notes as 'discovery:<source>@<iso-date>'. Kept as a literal so the whole note
// vocabulary this file classifies on reads in one place, next to SEED_NOTE,
// which cannot be imported at all. Pinned by the model-prices API test.
const DISCOVERY_NOTE_PREFIX = 'discovery:';
const isDiscoveryRow = (row: PriceRow) => row.note?.startsWith(DISCOVERY_NOTE_PREFIX) === true;

/** 'discovery:openrouter@2026-07-20' -> 'openrouter': which feed priced the row. */
const discoverySource = (row: PriceRow): string | undefined =>
  isDiscoveryRow(row) ? row.note?.slice(DISCOVERY_NOTE_PREFIX.length).split('@')[0] || undefined : undefined;

type Provenance = 'seed' | 'discovery' | 'operator';
const provenanceOf = (row: PriceRow): Provenance =>
  isSeedRow(row) ? 'seed' : isDiscoveryRow(row) ? 'discovery' : 'operator';

// Where a price came from is not a status, so its chip stays neutral.
export const PROVENANCE_COPY: Record<Provenance, { label: string; meaning: string }> = {
  seed: { label: 'Default', meaning: 'Value shipped in code or a seed row' },
  discovery: { label: 'Discovered', meaning: 'Value read from a provider feed' },
  operator: { label: 'Set by admin', meaning: 'Value an admin saved here' },
};

const seedKey = (modelId: string, unit: string) => `${modelId}|${unit}`;

/** Every rate field a tier can carry, in display order. */
export const RATE_FIELDS = [
  'input',
  'output',
  'cache_read',
  'cache_write',
  'image_input',
  'audio_input',
  'audio_cache_read',
  'audio_output',
] as const;
export type RateField = (typeof RATE_FIELDS)[number];
export const RATE_LABELS: Record<RateField, string> = {
  input: 'Input',
  output: 'Output',
  cache_read: 'Cache read',
  cache_write: 'Cache write',
  image_input: 'Image input',
  audio_input: 'Audio in',
  audio_cache_read: 'Audio cache',
  audio_output: 'Audio out',
};

/** Rates a realtime voice price needs above 0 on its lowest tier; without them voice settlement skips the row. */
export const VOICE_REQUIRED_FIELDS: readonly RateField[] = ['input', 'output', 'audio_input', 'audio_output'];

/** Why the API would refuse this realtime voice pricing (mirrors its billableRealtimeVoiceTier check), or null. */
export const voiceRateProblem = (pricing: Record<string, Partial<IModelPriceTier>>): string | null => {
  const tiers = Object.fromEntries(
    Object.entries(pricing).map(([threshold, tier]) => [threshold, { input: 0, output: 0, ...tier }])
  );
  return billableRealtimeVoiceTier(tiers)
    ? null
    : 'A realtime voice price needs input, output, audio in and audio out rates above 0 on its lowest tier.';
};

const lowestThreshold = (thresholds: string[]) => [...thresholds].sort((a, b) => Number(a) - Number(b))[0];

const UNIT_SUFFIX: Record<string, string> = {
  per_token: 'per 1M tokens',
  per_minute: 'per minute',
  per_image: 'per image',
};

/** Compact form for the narrow editor inputs; the modal states the full unit. */
export const UNIT_FIELD_SUFFIX: Record<string, string> = {
  per_token: '$/M',
  per_minute: '$/min',
  per_image: '$/img',
};

// The one place the token scale lives: display, editing, and submission all go
// through it, because a scaling applied in one direction and missed in the
// other is a 1e6 mispricing that takes effect the instant the row is appended.
const TOKENS_PER_MILLION = 1_000_000;

const formatUsd = (value: number) =>
  `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

// per_token rates are USD per single token and read best scaled to 1M; other
// units are already human-scale and must NOT be inflated.
export const formatRate = (unit: string, value: number | undefined) => {
  if (value === undefined) return '-';
  const scaled = unit === 'per_token' ? value * TOKENS_PER_MILLION : value;
  return formatUsd(scaled);
};

// Both directions trim to 10 significant digits: the 1e6 round trip leaves
// float noise at either end (stored 1.4999999999999999e-05 must present as 15,
// and an entered 0.2 must store as 2e-7, not 2.0000000000000002e-7, or the
// API's idempotency compare sees a change that isn't one). Same choice as
// readable() in b4m-core/services/src/modelDiscoveryService/pricePlan.ts.
const trimRoundTripNoise = (value: number) => Number(value.toPrecision(10));

/** Stored per-single-token rate -> the value the editor shows and edits. */
export const toDisplayedRate = (unit: string, stored: number) =>
  trimRoundTripNoise(unit === 'per_token' ? stored * TOKENS_PER_MILLION : stored);

/** Inverse of toDisplayedRate: the edited value back to the stored wire rate. */
export const toStoredRate = (unit: string, displayed: number) =>
  trimRoundTripNoise(unit === 'per_token' ? displayed / TOKENS_PER_MILLION : displayed);

/**
 * What a user pays for a rate the editor is showing. Display only: the markup
 * is applied when calls settle (usdToCredits), so it must never reach the wire
 * or the catalog would carry cost times markup and be marked up again on read.
 */
export const markedUpRate = (displayed: string | undefined) => {
  const value = Number(displayed);
  if (displayed === undefined || !Number.isFinite(value)) return '-';
  return formatUsd(value * getPriceMargin());
};

const firstTier = (row: PriceRow): IModelPriceTier => Object.values(row.pricing)[0] ?? { input: 0, output: 0 };

const numberCell = { fontVariantNumeric: 'tabular-nums' } as const;

// Axios errors carry the server's validation reason in response.data, while
// err.message is the useless generic 'Request failed with status code 400'.
// The envelope names it 'error' (server/middlewares/errorHandler.ts); 'message'
// stays as a fallback for endpoints that answer outside that envelope.
export const apiErrorMessage = (err: unknown, fallback: string) => {
  const e = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
  return e?.response?.data?.error || e?.response?.data?.message || e?.message || fallback;
};

// Mirrors MANUAL_REPRICE_BAND_ERROR_CODE in pages/api/admin/model-prices.ts
// (importing an API route here would drag the server into the SPA bundle);
// pinned by that route's test. It marks the one rejection an operator may waive,
// so a magnitude slip costs a second, deliberate click instead of nothing.
const BAND_ERROR_CODE = 'manual-reprice-over-band';

/**
 * The waiver token from a guardrail rejection, or null when the failure was
 * anything else. It is echoed back verbatim as `confirm`: the server recomputes
 * it from the resubmitted draft, so it can only ever waive the exact values
 * this rejection enumerated.
 */
export const bandConfirmToken = (err: unknown): string | null => {
  const data = (err as { response?: { data?: { code?: string; confirmToken?: string } } })?.response?.data;
  return data?.code === BAND_ERROR_CODE && typeof data.confirmToken === 'string' ? data.confirmToken : null;
};

/**
 * Admin manager for the versioned model price catalog. Rates are provider
 * cost beliefs in USD (shown AND edited per 1M tokens, stored per token); what
 * users pay is always this cost times the published uniform markup, so nothing
 * here writes markup.
 * All writes are append-only rows via /api/admin/model-prices.
 */
export type ModelPricingCatalogProps = {
  /** Controlled model filter; without it the catalog keeps its own. */
  modelFilter?: string;
  onModelFilterChange?: (value: string) => void;
  /** For a host page that already titles this view: no section header, and the actions sit beside the search. */
  hideHeading?: boolean;
  /** Rendered beside the refresh button. */
  toolbarActions?: React.ReactNode;
  /** Changing this refetches the rows, for a write made outside the table. */
  refreshKey?: number;
  /** Called after a reprice or revert lands. */
  onPricesChanged?: () => void;
};

export const ModelPricingCatalog: React.FC<ModelPricingCatalogProps> = ({
  modelFilter,
  onModelFilterChange,
  hideHeading = false,
  toolbarActions,
  refreshKey = 0,
  onPricesChanged,
}) => {
  const [rows, setRows] = useState<PriceRow[]>([]);
  // Revert to seed is refused for a pair with no seed entry, so it is only offered for these.
  const [seeded, setSeeded] = useState<ReadonlySet<string>>(new Set());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Held apart from `error` so a failed write shows in its dialog and never replaces the table.
  const [writeError, setWriteError] = useState<string | null>(null);
  const modelIndex = useModelIndex();
  const [localFilter, setLocalFilter] = useState('');
  const filter = modelFilter ?? localFilter;
  const setFilter = onModelFilterChange ?? setLocalFilter;

  const [repriceTarget, setRepriceTarget] = useState<PriceRow | null>(null);
  const [draftRates, setDraftRates] = useState<Record<string, Record<string, string>>>({});
  const [note, setNote] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  // Waiver token from the server's guardrails; cleared on any edit so a confirm
  // can only ever waive the exact values the server rejected (the server also
  // re-derives the token, so a stale one is refused there too).
  const [confirmToken, setConfirmToken] = useState<string | null>(null);

  const [revertTarget, setRevertTarget] = useState<PriceRow | null>(null);
  const [historyModel, setHistoryModel] = useState<string | null>(null);
  const [history, setHistory] = useState<PriceRow[] | null>(null);
  // Held apart from `error` so a failed history load shows in its drawer and never replaces the table.
  const [historyError, setHistoryError] = useState<string | null>(null);
  // Counts history requests; a slower earlier response must not overwrite the drawer for the latest one.
  const historyRequestRef = useRef(0);

  // Loads overlap (refresh, post-write reload, a finished discovery run); only the latest may land.
  const latestFetchRef = useRef(0);

  const fetchRows = useCallback(async () => {
    const fetchId = ++latestFetchRef.current;
    setIsLoading(true);
    setError(null);
    try {
      const res = await api.get<{ rows: PriceRow[]; seeded?: { modelId: string; unit: string }[] }>(
        '/api/admin/model-prices'
      );
      if (fetchId !== latestFetchRef.current) return;
      setRows([...res.data.rows].sort((a, b) => a.modelId.localeCompare(b.modelId)));
      setSeeded(new Set((res.data.seeded ?? []).map(entry => seedKey(entry.modelId, entry.unit))));
    } catch (err) {
      if (fetchId !== latestFetchRef.current) return;
      setError(apiErrorMessage(err, 'Failed to load the price catalog'));
    } finally {
      if (fetchId === latestFetchRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchRows();
  }, [fetchRows, refreshKey]);

  // An id the model list does not know keeps its writes: the server refuses only known types it does not bill by row.
  const canWritePrice = (modelId: string) => {
    const type = modelIndex.data?.byId.get(modelId)?.type;
    return type === undefined || PRICE_ROW_BILLED_MODEL_TYPES.has(type);
  };
  const isVoice = (modelId: string) => modelIndex.data?.byId.get(modelId)?.type === 'realtime-voice';

  // Drafts are held in the DISPLAYED unit (per 1M for token rows), so what the
  // editor shows always matches the table it was opened from.
  const openReprice = (row: PriceRow) => {
    const drafts: Record<string, Record<string, string>> = {};
    for (const [threshold, tier] of Object.entries(row.pricing)) {
      drafts[threshold] = {};
      for (const field of RATE_FIELDS) {
        const value = tier[field];
        if (value !== undefined) drafts[threshold][field] = String(toDisplayedRate(row.unit, value));
      }
    }
    if (isVoice(row.modelId)) {
      const lowest = drafts[lowestThreshold(Object.keys(drafts))];
      for (const field of VOICE_REQUIRED_FIELDS) if (lowest && lowest[field] === undefined) lowest[field] = '';
    }
    setDraftRates(drafts);
    setNote('');
    setWriteError(null);
    setConfirmToken(null);
    setRepriceTarget(row);
  };

  const openRevert = (row: PriceRow) => {
    setWriteError(null);
    setRevertTarget(row);
  };

  const editRate = (threshold: string, field: string, value: string) => {
    setConfirmToken(null);
    setDraftRates(prev => ({ ...prev, [threshold]: { ...prev[threshold], [field]: value } }));
  };

  const repriceUnit = repriceTarget?.unit ?? '';
  const repriceUnitLabel = UNIT_SUFFIX[repriceUnit] ?? repriceUnit;

  const draftPricing = useMemo(() => {
    const pricing: Record<string, Record<string, number>> = {};
    for (const [threshold, fields] of Object.entries(draftRates)) {
      pricing[threshold] = {};
      for (const [field, raw] of Object.entries(fields))
        pricing[threshold][field] = toStoredRate(repriceUnit, Number(raw));
    }
    return pricing;
  }, [draftRates, repriceUnit]);
  const repriceVoice = repriceTarget !== null && isVoice(repriceTarget.modelId);
  const repricePeakShare = repriceTarget
    ? modelIndex.data?.byId.get(repriceTarget.modelId)?.offPeakMultiplier
    : undefined;
  const voiceProblem = repriceVoice ? voiceRateProblem(draftPricing) : null;
  // The API refuses a 0 key beside higher ones, so such a row is corrected from Add price, which reads its keys as lower bounds.
  const repriceLegacy = repriceTarget !== null && hasZeroTierBesideHigher(Object.keys(repriceTarget.pricing));
  const draftInvalid =
    voiceProblem !== null ||
    repriceLegacy ||
    Object.values(draftRates).some(fields =>
      Object.values(fields).some(raw => raw.trim() === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0)
    );

  const submitReprice = async (waiver?: string) => {
    if (!repriceTarget) return;
    setIsSaving(true);
    setWriteError(null);
    try {
      await api.post('/api/admin/model-prices', {
        modelId: repriceTarget.modelId,
        unit: repriceTarget.unit,
        pricing: draftPricing,
        note: note.trim(),
        ...(waiver ? { confirm: waiver } : {}),
      });
      setRepriceTarget(null);
      setConfirmToken(null);
      onPricesChanged?.();
      await fetchRows();
    } catch (err) {
      setWriteError(apiErrorMessage(err, 'Reprice failed'));
      setConfirmToken(bandConfirmToken(err));
    } finally {
      setIsSaving(false);
    }
  };

  const submitRevert = async () => {
    if (!revertTarget) return;
    setIsSaving(true);
    setWriteError(null);
    try {
      await api.post('/api/admin/model-prices', {
        modelId: revertTarget.modelId,
        unit: revertTarget.unit,
        action: 'revert-to-seed',
      });
      setRevertTarget(null);
      onPricesChanged?.();
      await fetchRows();
    } catch (err) {
      setWriteError(apiErrorMessage(err, 'Revert failed'));
    } finally {
      setIsSaving(false);
    }
  };

  const openHistory = async (modelId: string) => {
    const requestId = ++historyRequestRef.current;
    setHistoryModel(modelId);
    setHistory(null);
    setHistoryError(null);
    try {
      const res = await api.get<{ history: PriceRow[] }>(
        `/api/admin/model-prices?history=${encodeURIComponent(modelId)}`
      );
      if (requestId !== historyRequestRef.current) return;
      setHistory(res.data.history);
    } catch (err) {
      if (requestId !== historyRequestRef.current) return;
      setHistoryError(apiErrorMessage(err, 'Failed to load history'));
    }
  };

  const closeHistory = () => {
    historyRequestRef.current++;
    setHistoryModel(null);
    setHistoryError(null);
  };

  const visibleRows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return rows;
    // A full id narrows to that model alone, so a deep link to gpt-4 does not also list gpt-4o.
    const exact = rows.filter(row => row.modelId.toLowerCase() === needle);
    return exact.length > 0 ? exact : rows.filter(row => row.modelId.toLowerCase().includes(needle));
  }, [rows, filter]);

  const refreshButton = (
    <IconButton
      size="sm"
      onClick={() => void fetchRows()}
      disabled={isLoading}
      aria-label="Refresh the price catalog"
      data-testid="model-pricing-refresh-btn"
    >
      <RefreshIcon />
    </IconButton>
  );
  const filterBar = (
    <FilterBar
      state={{ query: filter, view: '', filters: {} }}
      searchLabel="Filter by model id"
      onChange={patch => {
        if (patch.query !== undefined) setFilter(patch.query);
      }}
    />
  );

  return (
    <Stack gap={2} data-testid="model-pricing-catalog">
      {hideHeading ? (
        <Stack gap={1}>
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
            Users pay this cost times the published uniform markup. Changes append versioned rows; history is never
            edited.
          </Typography>
          <Stack direction="row" flexWrap="wrap" alignItems="center" justifyContent="space-between" gap={1}>
            <Box sx={{ flex: '1 1 16rem', minWidth: 0 }}>{filterBar}</Box>
            <Stack direction="row" gap={1} alignItems="center" data-testid="model-pricing-toolbar-actions">
              {refreshButton}
              {toolbarActions}
            </Stack>
          </Stack>
        </Stack>
      ) : (
        <>
          <AdminPageHeader
            level="section"
            title="Model pricing"
            count={visibleRows.length}
            description="Provider cost in USD; token rates per 1M. Changes append versioned rows and preserve history."
            actions={
              <>
                {refreshButton}
                {toolbarActions}
              </>
            }
          />
          {filterBar}
        </>
      )}

      <Stack gap={1}>
        <UpdatingBar active={isLoading && rows.length > 0} testId="model-pricing-updating" />
        {error && rows.length > 0 && (
          <Alert color="danger" data-testid="model-pricing-error">
            {error}
          </Alert>
        )}
        <DataTable
          label="Model pricing"
          testId="model-pricing-table"
          rows={visibleRows}
          getRowId={row => seedKey(row.modelId, row.unit)}
          rowTestId={row => `model-pricing-row-${row.modelId}-${row.unit}`}
          loading={isLoading && rows.length === 0}
          error={error && rows.length === 0 ? error : undefined}
          onRetry={() => void fetchRows()}
          pagination={false}
          minWidth="68.5rem"
          maxHeight="calc(100vh - 240px)"
          empty={
            filter.trim() ? (
              <Box data-testid="model-pricing-filter-empty">
                <EmptyState
                  title="No prices match these filters"
                  action={
                    <Button
                      variant="outlined"
                      onClick={() => setFilter('')}
                      data-testid="model-pricing-clear-filters-btn"
                    >
                      Clear filters
                    </Button>
                  }
                />
              </Box>
            ) : undefined
          }
          columns={[
            {
              id: 'model',
              label: 'Model',
              render: row => (
                <>
                  {row.modelId}
                  {Object.keys(row.pricing).length > 1 && (
                    <Typography level="body-xs" color="neutral" data-testid={`model-pricing-ranges-${row.modelId}`}>
                      {rangeLabels(row.pricing).join(', ')}
                    </Typography>
                  )}
                </>
              ),
            },
            { id: 'unit', label: 'Unit', render: row => UNIT_SUFFIX[row.unit] ?? row.unit },
            { id: 'input', label: 'Input', numeric: true, render: row => formatRate(row.unit, firstTier(row).input) },
            {
              id: 'output',
              label: 'Output',
              numeric: true,
              render: row => formatRate(row.unit, firstTier(row).output),
            },
            {
              id: 'audio-in',
              label: 'Audio in',
              numeric: true,
              render: row => formatRate(row.unit, firstTier(row).audio_input),
            },
            {
              id: 'audio-out',
              label: 'Audio out',
              numeric: true,
              render: row => formatRate(row.unit, firstTier(row).audio_output),
            },
            {
              id: 'effective',
              label: 'Effective from',
              render: row => new Date(row.effectiveFrom).toLocaleDateString(),
            },
            {
              id: 'source',
              label: 'Source',
              render: row => {
                const provenance = provenanceOf(row);
                const source = discoverySource(row);
                return (
                  <Chip
                    size="sm"
                    color="neutral"
                    variant="soft"
                    title={`${PROVENANCE_COPY[provenance].meaning}${source ? ` (${source})` : ''}`}
                    data-provenance={provenance}
                    data-testid={`model-pricing-source-${row.modelId}-${row.unit}`}
                  >
                    {PROVENANCE_COPY[provenance].label}
                  </Chip>
                );
              },
            },
          ]}
          // Reprice, History and Revert: three icon buttons.
          actionsWidth="8rem"
          rowActions={row => (
            <>
              {canWritePrice(row.modelId) && (
                <ModelWriteAction>
                  {disabled => (
                    <IconButton
                      size="sm"
                      title="Reprice"
                      aria-label={`Reprice ${row.modelId}`}
                      disabled={disabled}
                      onClick={() => openReprice(row)}
                      data-testid={`model-pricing-reprice-${row.modelId}-${row.unit}`}
                    >
                      <EditIcon fontSize="small" />
                    </IconButton>
                  )}
                </ModelWriteAction>
              )}
              <IconButton
                size="sm"
                title="History"
                aria-label={`Price history for ${row.modelId}`}
                onClick={() => void openHistory(row.modelId)}
                data-testid={`model-pricing-history-${row.modelId}-${row.unit}`}
              >
                <HistoryIcon fontSize="small" />
              </IconButton>
              {!isSeedRow(row) && seeded.has(seedKey(row.modelId, row.unit)) && canWritePrice(row.modelId) && (
                <ModelWriteAction>
                  {disabled => (
                    <IconButton
                      size="sm"
                      title="Revert to seed pricing"
                      aria-label={`Revert ${row.modelId} to seed pricing`}
                      disabled={disabled}
                      onClick={() => openRevert(row)}
                      data-testid={`model-pricing-revert-${row.modelId}-${row.unit}`}
                    >
                      <ReplayIcon fontSize="small" />
                    </IconButton>
                  )}
                </ModelWriteAction>
              )}
            </>
          )}
        />
      </Stack>

      <AdminDialog
        open={repriceTarget !== null}
        onClose={() => setRepriceTarget(null)}
        title={`Reprice ${repriceTarget?.modelId ?? ''}`}
        width={500}
        data-testid="reprice-modal"
      >
        {writeError && (
          // pre-line: a guardrail rejection enumerates one violation per
          // line, and every line has to be readable before "Apply anyway".
          <Alert color="danger" size="sm" sx={{ whiteSpace: 'pre-line' }} data-testid="reprice-modal-error">
            {writeError}
          </Alert>
        )}
        <Typography level="body-sm" color="neutral" data-testid="reprice-unit-help">
          Raw provider cost in USD {repriceUnitLabel}, as providers publish it. This appends a new operator row taking
          effect immediately; seeding will no longer manage this model until reverted.
        </Typography>
        {repriceLegacy && (
          <Alert color="warning" size="sm" sx={{ mt: 1 }} data-testid="reprice-legacy-note">
            This price bills each range at the next tier up, because its tiers were keyed as lower bounds. Correct it
            from Add price, which reads them that way.
          </Alert>
        )}
        {repricePeakShare !== undefined && (
          <Typography level="body-sm" color="warning" data-testid="reprice-peak-help">
            Enter the peak rate. This model bills {Math.round((1 - repricePeakShare) * 100)}% less outside its peak
            hours, so an off-peak rate entered here would be discounted twice.
          </Typography>
        )}
        <Stack spacing={1} sx={{ mt: 1 }}>
          {Object.entries(draftRates).map(([threshold, fields]) => (
            <Box key={threshold}>
              {Object.keys(draftRates).length > 1 && (
                <Typography level="body-xs" color="neutral">
                  {repriceTarget ? rangeLabelForKey(repriceTarget.pricing, threshold) : threshold}
                </Typography>
              )}
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                {Object.entries(fields).map(([field, raw]) => (
                  <FormControl
                    key={field}
                    required={
                      repriceVoice &&
                      threshold === lowestThreshold(Object.keys(draftRates)) &&
                      VOICE_REQUIRED_FIELDS.includes(field as RateField)
                    }
                    sx={{ width: 130 }}
                  >
                    <FormLabel>
                      {RATE_LABELS[field as RateField]} {UNIT_FIELD_SUFFIX[repriceUnit] ?? repriceUnit}
                    </FormLabel>
                    <Input
                      size="sm"
                      value={raw}
                      onChange={e => editRate(threshold, field, e.target.value)}
                      slotProps={{ input: { 'data-testid': `reprice-rate-${threshold}-${field}` } }}
                    />
                  </FormControl>
                ))}
              </Stack>
              <Typography level="body-xs" color="neutral" data-testid={`reprice-markup-${threshold}`}>
                At the published {getPriceMargin()}x markup a user pays about {markedUpRate(fields.input)} in /{' '}
                {markedUpRate(fields.output)} out {repriceUnitLabel}. Entered rates stay raw cost.
              </Typography>
            </Box>
          ))}
          {voiceProblem && (
            <Typography level="body-xs" color="danger" data-testid="reprice-voice-problem">
              {voiceProblem}
            </Typography>
          )}
          <FormControl required>
            <FormLabel>Note (audit trail: where does this price come from?)</FormLabel>
            <Textarea
              minRows={2}
              value={note}
              onChange={e => setNote(e.target.value)}
              slotProps={{ textarea: { 'data-testid': 'reprice-note-input' } }}
            />
          </FormControl>
          <Stack direction="row" spacing={1} justifyContent="flex-end">
            <Button variant="plain" color="neutral" onClick={() => setRepriceTarget(null)}>
              Cancel
            </Button>
            <Button
              disabled={note.trim() === '' || draftInvalid || isSaving}
              loading={isSaving}
              onClick={() => submitReprice()}
              data-testid="reprice-save-btn"
            >
              Append price row
            </Button>
            {confirmToken !== null && (
              <Button
                color="danger"
                disabled={note.trim() === '' || draftInvalid || isSaving}
                loading={isSaving}
                onClick={() => submitReprice(confirmToken)}
                data-testid="reprice-confirm-band-btn"
              >
                Apply anyway
              </Button>
            )}
          </Stack>
        </Stack>
      </AdminDialog>

      <AdminDialog
        open={revertTarget !== null}
        onClose={() => setRevertTarget(null)}
        title={`Revert ${revertTarget?.modelId ?? ''} to seed pricing?`}
        data-testid="revert-modal"
      >
        {writeError && (
          <Alert color="danger" size="sm" data-testid="revert-modal-error">
            {writeError}
          </Alert>
        )}
        <Typography level="body-sm" color="neutral">
          Appends the adapter table&apos;s current rates under the seed note, so future adapter reprices flow to this
          model automatically again. The operator row stays in history.
        </Typography>
        <Stack direction="row" spacing={1} justifyContent="flex-end" sx={{ mt: 1 }}>
          <Button variant="plain" color="neutral" onClick={() => setRevertTarget(null)}>
            Cancel
          </Button>
          <Button color="warning" loading={isSaving} onClick={submitRevert} data-testid="revert-confirm-btn">
            Revert
          </Button>
        </Stack>
      </AdminDialog>

      <Drawer anchor="right" open={historyModel !== null} onClose={closeHistory} size="md">
        <Box sx={{ p: 2 }} data-testid="history-drawer">
          <Typography level="title-md" sx={{ mb: 1 }}>
            Price history: {historyModel}
          </Typography>
          {historyError ? (
            <Box data-testid="model-pricing-history-error">
              <ErrorState message={historyError} onRetry={() => historyModel && void openHistory(historyModel)} />
            </Box>
          ) : history === null ? (
            <CircularProgress size="sm" />
          ) : (
            <Stack spacing={1}>
              {history.map((row, idx) => {
                const tier = firstTier(row);
                // Diff against the chronologically previous row (history is newest
                // first), across EVERY tier: a reprice touching only a higher
                // threshold must not read as "no rate changes" in an audit view.
                const prior = history[idx + 1];
                const thresholds = prior
                  ? Array.from(new Set([...Object.keys(row.pricing), ...Object.keys(prior.pricing)])).sort(
                      (a, b) => Number(a) - Number(b)
                    )
                  : [];
                const multiTier = thresholds.length > 1;
                const changes = prior
                  ? thresholds.flatMap(threshold =>
                      RATE_FIELDS.filter(
                        f => (row.pricing[threshold]?.[f] ?? undefined) !== (prior.pricing[threshold]?.[f] ?? undefined)
                      ).map(f => ({ threshold, f }))
                    )
                  : [];
                return (
                  <Sheet key={idx} variant="soft" sx={{ p: 1, borderRadius: 'sm' }} data-testid="history-row">
                    <Stack direction="row" spacing={1} alignItems="center">
                      <Typography level="body-sm">{new Date(row.effectiveFrom).toLocaleString()}</Typography>
                      <Chip
                        size="sm"
                        color="neutral"
                        variant="soft"
                        title={PROVENANCE_COPY[provenanceOf(row)].meaning}
                        data-provenance={provenanceOf(row)}
                        data-testid="history-who"
                      >
                        {row.repricedBy ?? PROVENANCE_COPY[provenanceOf(row)].label}
                      </Chip>
                    </Stack>
                    <Typography level="body-sm" sx={{ fontStyle: 'italic' }}>
                      {row.note || 'no note'}
                    </Typography>
                    {prior ? (
                      changes.length === 0 ? (
                        <Typography level="body-xs">no rate changes</Typography>
                      ) : (
                        changes.map(({ threshold, f }) => (
                          <Typography
                            key={`${threshold}-${f}`}
                            level="body-xs"
                            sx={numberCell}
                            data-testid={`history-diff-${threshold}-${f}`}
                          >
                            {RATE_LABELS[f]}
                            {multiTier
                              ? ` (${rangeLabelForKey(row.pricing[threshold] ? row.pricing : (prior?.pricing ?? {}), threshold)})`
                              : ''}
                            :{' '}
                            <Typography component="span" color="danger" sx={{ textDecoration: 'line-through' }}>
                              {formatRate(row.unit, prior.pricing[threshold]?.[f])}
                            </Typography>{' '}
                            {'->'}{' '}
                            <Typography component="span" color="success">
                              {formatRate(row.unit, row.pricing[threshold]?.[f])}
                            </Typography>
                          </Typography>
                        ))
                      )
                    ) : (
                      <Typography level="body-xs" sx={numberCell}>
                        in {formatRate(row.unit, tier.input)} / out {formatRate(row.unit, tier.output)}
                        {tier.image_input !== undefined && ` / image input ${formatRate(row.unit, tier.image_input)}`}
                        {tier.audio_input !== undefined &&
                          ` / audio in ${formatRate(row.unit, tier.audio_input)} / audio out ${formatRate(row.unit, tier.audio_output)}`}{' '}
                        ({UNIT_SUFFIX[row.unit] ?? row.unit})
                      </Typography>
                    )}
                  </Sheet>
                );
              })}
            </Stack>
          )}
        </Box>
      </Drawer>
    </Stack>
  );
};
