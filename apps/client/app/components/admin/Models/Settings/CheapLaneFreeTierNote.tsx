import { useMemo } from 'react';
import { Stack, Typography } from '@mui/joy';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import {
  adminSettingPath,
  cheapLaneModelStatuses,
  readCheapLaneSettings,
  settingsMap,
  type AdminModelRow,
  type CheapLaneCatalogEntry,
  type CheapLaneModelStatus,
  type CheapLaneSettingName,
} from '@bike4mind/common';
import { ADMIN_MODELS_QUERY_KEY, fetchAllAdminModels } from '@client/app/hooks/data/adminModels';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import { StatusChip } from '../../shared/StatusChip';
import { AdminPointerLink } from '../../shared/AdminPointerLink';

export const CHEAP_LANE_HELP_TEXT =
  'Eligible text models in this list can use the cheap lane once it is switched on and a daily credit ceiling is set. The lane applies prompt and request-rate limits to free and new accounts and a daily credit ceiling to free accounts. Media models and text models above the output price ceiling stay under the ordinary limits.';
export const CHEAP_LANE_POINTER_TEXT = 'Cheap Lane and its limits are edited in';
export const CHEAP_LANE_POINTER_LINK = 'Admin Settings > Credits';

/** Reads a stored settings row the way the server parses it, falling back to the definition's default. */
function storedSetting(stored: ReadonlyMap<string, unknown>, key: CheapLaneSettingName): unknown {
  const definition = settingsMap[key];
  const result = definition.schema.safeParse(stored.get(key));
  return result.success ? result.data : definition.defaultValue;
}

/** An admin model row as lane membership reads it: per-token tiers only, so a media price never counts. */
export function toCheapLaneCatalogEntry(row: AdminModelRow): CheapLaneCatalogEntry {
  const perToken = row.price && (row.price.source === 'build' || row.price.unit === 'per_token');
  return {
    id: row.id,
    type: row.type,
    freeToRun: row.freeToRun,
    pricing: perToken && row.price ? (row.price.pricing as unknown as CheapLaneCatalogEntry['pricing']) : null,
  };
}

const formatUsd = (usd: number) => `$${Number(usd.toPrecision(3))}`;

function chipFor(status: CheapLaneModelStatus, ceiling: number): { tone: AdminStatusTone; label: string } {
  if (status.inLane) return { tone: 'good', label: 'In cheap lane' };
  switch (status.reason) {
    case 'not_text':
      return { tone: 'neutral', label: 'Media model' };
    case 'over_price_ceiling':
      return {
        tone: 'warn',
        label: `Over price ceiling (${formatUsd(status.outputUsdPer1M ?? 0)} > ${formatUsd(ceiling)} per 1M out)`,
      };
    case 'unpriced':
      return { tone: 'warn', label: 'No price' };
    case 'not_in_catalog':
      return { tone: 'neutral', label: 'Not in catalog' };
  }
}

/**
 * Under Free-Tier Allowed Models: how the list connects to the cheap lane (b4m-core/common/src/cheapLane.ts), a
 * link to the lane's own settings, and, while Cheap Lane is on, where each listed model stands and why.
 */
export function CheapLaneFreeTierNote({ stored }: { stored: ReadonlyMap<string, unknown> }) {
  const router = useRouter();
  const settings = useMemo(() => readCheapLaneSettings(key => storedSetting(stored, key)), [stored]);
  const needsDailyCeiling = storedSetting(stored, 'cheapLaneEnabled') === true && !settings.enabled;
  const catalog = useQuery({
    queryKey: [...ADMIN_MODELS_QUERY_KEY, 'cheap-lane-catalog'],
    queryFn: () => fetchAllAdminModels({ filter: { view: 'all', showFoundationIds: true } }),
    enabled: settings.enabled && settings.listedModels.length > 0,
  });
  const statuses = useMemo(
    () => (catalog.data ? cheapLaneModelStatuses(settings, catalog.data.rows.map(toCheapLaneCatalogEntry)) : []),
    [catalog.data, settings]
  );

  const href = adminSettingPath('cheapLaneEnabled');

  return (
    <Stack gap={1} data-testid="models-settings-cheap-lane-note">
      <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid="models-settings-cheap-lane-help">
        {CHEAP_LANE_HELP_TEXT}
      </Typography>
      <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
        {CHEAP_LANE_POINTER_TEXT}{' '}
        <AdminPointerLink
          href={href}
          onNavigate={() => void router.navigate({ href })}
          data-testid="models-settings-cheap-lane-link"
        >
          {CHEAP_LANE_POINTER_LINK}
        </AdminPointerLink>
        .
      </Typography>
      {needsDailyCeiling && (
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
          Set a positive Daily Credit Ceiling to activate Cheap Lane. Ordinary spend caps still apply.
        </Typography>
      )}
      {settings.enabled && settings.listedModels.length > 0 && (
        <Stack gap={0.75} data-testid="models-settings-cheap-lane-models">
          {catalog.isLoading && (
            <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
              Checking the listed models against the catalog...
            </Typography>
          )}
          {catalog.isError && (
            <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
              The model catalog could not be loaded, so the lane status of each model is not shown.
            </Typography>
          )}
          {statuses.map(status => {
            const chip = chipFor(status, settings.maxOutputUsdPer1M);
            return (
              <Stack key={status.id} direction="row" alignItems="center" gap={1} flexWrap="wrap">
                <Typography level="body-sm" sx={{ fontFamily: 'code' }}>
                  {status.id}
                </Typography>
                <StatusChip
                  tone={chip.tone}
                  label={chip.label}
                  data-testid={`models-settings-cheap-lane-chip-${status.id}`}
                />
              </Stack>
            );
          })}
        </Stack>
      )}
    </Stack>
  );
}
