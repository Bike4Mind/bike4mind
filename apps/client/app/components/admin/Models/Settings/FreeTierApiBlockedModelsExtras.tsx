import { Box, Chip, Stack, Typography } from '@mui/joy';
import { isFreeTierApiBlockedModel, matchesBlockedModelEntry } from '@bike4mind/common';
import type { StringListDraft } from '../../AdminStringListSettingField';
import { useModelIndex } from '../Discovery/useModelIndex';

const SUGGESTED_FAMILIES = [
  { id: 'claude-opus', name: 'Claude Opus', entry: 'claude-opus-*' },
  { id: 'claude-sonnet', name: 'Claude Sonnet', entry: 'claude-sonnet-*' },
] as const;

const PREVIEW_NAME_LIMIT = 8;
const TEST_ID = 'free-tier-api-blocked';

export const FREE_TIER_GATE_OFF_NOTE = 'Turn on the Free-Tier Model Gate to use this list.';

function blockedSummary(names: string[]): string {
  const hidden = names.length - PREVIEW_NAME_LIMIT;
  const shown = names.slice(0, PREVIEW_NAME_LIMIT).join(', ');
  return `Blocks ${names.length} ${names.length === 1 ? 'model' : 'models'}: ${shown}${hidden > 0 ? ` and ${hidden} more` : ''}`;
}

function BlockedModelsPreview({ entries }: { entries: string[] }) {
  const { data, isLoading } = useModelIndex();
  if (entries.length === 0) {
    return (
      <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid={`${TEST_ID}-empty`}>
        No models are blocked for free API use.
      </Typography>
    );
  }
  if (isLoading) {
    return (
      <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid={`${TEST_ID}-loading`}>
        Checking models...
      </Typography>
    );
  }
  // The preview is a convenience: without the model list the field still edits and saves.
  if (!data) return null;

  const current = [...data.byId.values()].filter(model => model.status !== 'retired');
  // By name, so a model offered both directly and through Bedrock counts once.
  const blockedNames = [
    ...new Set(current.filter(model => isFreeTierApiBlockedModel(model.id, entries)).map(model => model.name)),
  ];
  const unmatched = data.truncated
    ? []
    : [...new Set(entries)].filter(entry => !current.some(model => matchesBlockedModelEntry(model.id, entry)));
  return (
    <>
      {blockedNames.length > 0 && (
        <Typography level="body-sm" sx={{ color: 'admin.ink' }} data-testid={`${TEST_ID}-summary`}>
          {blockedSummary(blockedNames)}
        </Typography>
      )}
      {unmatched.map(entry => (
        <Typography
          key={entry}
          level="body-sm"
          sx={{ color: 'admin.status.warn.foreground', overflowWrap: 'anywhere' }}
          data-testid={`${TEST_ID}-no-match`}
        >
          {`"${entry}" matches no current model.`}
        </Typography>
      ))}
    </>
  );
}

/** Family shortcuts and a live preview for the freeTierApiBlockedModels field, both acting on its unsaved draft. */
export function FreeTierApiBlockedModelsExtras({
  draft: { entries, setEntries, disabled },
  gateOff,
}: {
  draft: StringListDraft;
  gateOff: boolean;
}) {
  const listed = new Set(entries.map(entry => entry.toLowerCase()));
  const suggestions = SUGGESTED_FAMILIES.filter(({ entry }) => !listed.has(entry));
  return (
    <Stack gap={1} sx={{ mt: 1 }} data-testid={`${TEST_ID}-extras`}>
      {suggestions.length > 0 && (
        <Stack direction="row" gap={1} sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
            Add:
          </Typography>
          {suggestions.map(({ id, name, entry }) => (
            <Chip
              key={entry}
              variant="outlined"
              color="neutral"
              disabled={disabled}
              onClick={() => setEntries([...entries, entry])}
              slotProps={{
                action: {
                  // Joy points aria-labelledby at the visible text, which would win over the aria-label.
                  'aria-labelledby': undefined,
                  'aria-label': `Block ${name} for free API use`,
                  'data-testid': `${TEST_ID}-add-${id}`,
                },
              }}
            >
              + {name}
            </Chip>
          ))}
        </Stack>
      )}
      <Box aria-live="polite" data-testid={`${TEST_ID}-preview`}>
        {gateOff ? (
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid={`${TEST_ID}-gate-off`}>
            {FREE_TIER_GATE_OFF_NOTE}
          </Typography>
        ) : (
          <BlockedModelsPreview entries={entries} />
        )}
      </Box>
    </Stack>
  );
}
