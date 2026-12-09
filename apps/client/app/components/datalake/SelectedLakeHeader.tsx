import { Box, Button, Chip, Stack, Tooltip } from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import LakeSourceConnectActions from '@client/app/components/DataLakeWizard/steps/LakeSourceConnectActions';
import { useConfigureLake } from '@client/app/components/datalake/useConfigureLake';
import { canConnectLakeConnector, lakeVisibilityLabel } from '@client/app/components/datalake/lakeVisibility';
import { toWizardTargetLake, useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { isGeneratedLakeTagPrefix, type RetrievabilityLabeledDataLake } from '@bike4mind/common';

/**
 * What the scoped lake is and the lake-level actions on it - the home those actions never had
 * (#1645). Lake-level work previously required Manage lakes -> pick a lake -> Add files, which
 * put "connect a Drive folder" three navigations deep and made an attached source invisible from
 * every surface but the wizard.
 *
 * Sits under DataLakeLakePicker and ActiveLakeScopeStrip inside the in-chat tree card, so it is laid
 * out for that card's width (#1943). The lake's name, draft and not-searched state live on the
 * strip; this header adds its visibility and file-tag prefix, which the strip does not show, plus
 * the lake actions. Rendered only when a specific lake is scoped, so the default all-lakes view
 * spends no vertical room on it.
 *
 * Lifecycle (archive / delete / purge / settings) is deliberately NOT duplicated here - it stays
 * in the manager panel; Configure opens the lake page, or calls the host's onConfigureLake. A second set
 * of destructive controls on a second surface is how the two drift apart.
 */
export default function SelectedLakeHeader({
  lake,
  onConfigureLake,
}: {
  lake: RetrievabilityLabeledDataLake;
  onConfigureLake?: (lake: RetrievabilityLabeledDataLake) => void;
}) {
  const openWizardForLake = useDataLakeWizardStore(s => s.openWizardForLake);
  const configureLake = useConfigureLake(onConfigureLake);

  // Drive and GitHub connect need an org manager on an org lake and the creator on a personal one server-side
  // (the status route 404s otherwise). Gating on the same condition keeps a permanently disabled
  // button off every header the caller cannot connect, rather than an action that can only fail.
  const canConnectSource = canConnectLakeConnector(lake);

  return (
    <Box
      data-testid="datalake-selected-lake-header"
      sx={{ px: '12px', pt: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}
    >
      <Stack direction="row" alignItems="center" gap={0.5} flexWrap="wrap">
        <Chip
          size="sm"
          variant="outlined"
          color="neutral"
          sx={{ fontSize: '11px' }}
          data-testid="datalake-selected-lake-visibility"
        >
          {lakeVisibilityLabel(lake)}
        </Chip>
        {!isGeneratedLakeTagPrefix(lake) && (
          <Chip
            size="sm"
            variant="soft"
            color="neutral"
            sx={{ fontSize: '11px' }}
            data-testid="datalake-selected-lake-prefix"
          >
            {lake.fileTagPrefix}
          </Chip>
        )}
      </Stack>

      <Stack direction="row" gap={0.5} flexWrap="wrap">
        {lake.canManage && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            startDecorator={<AddIcon sx={{ fontSize: 16 }} />}
            data-testid="datalake-selected-lake-addfiles-btn"
            onClick={() => openWizardForLake(toWizardTargetLake(lake))}
          >
            Add files
          </Button>
        )}
        <Tooltip title="Open the lake page. Archive and delete live in the manager" size="sm">
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            startDecorator={<SettingsOutlinedIcon sx={{ fontSize: 16 }} />}
            data-testid="datalake-selected-lake-manage-btn"
            onClick={() => configureLake(lake)}
          >
            Configure
          </Button>
        </Tooltip>
      </Stack>

      {/* The source row: for a lake the caller can connect this is the whole connect/re-sync/disconnect control, so
          attaching a Drive folder or GitHub repository is one step from the chat instead of three. Its own controls
          wrap, which is what keeps it inside the tree card's width. */}
      {canConnectSource && (
        <Box data-testid="datalake-selected-lake-source">
          <LakeSourceConnectActions lake={lake} />
        </Box>
      )}
    </Box>
  );
}
