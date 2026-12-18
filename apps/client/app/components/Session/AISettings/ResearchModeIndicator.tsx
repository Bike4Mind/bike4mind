import { FC, useMemo } from 'react';
import { Button, Tooltip, useTheme } from '@mui/joy';
import ScienceIcon from '@mui/icons-material/ScienceOutlined';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useAdvancedAISettings } from './useAdvancedAISettingsStore';
import { isImageModel } from '@client/app/utils/commands';
import { orange } from '@client/app/utils/themes/colors';
import { statusPillSx, useStatusLineCompact } from '@client/app/components/Session/SessionBottom/ComposerStatusLine';

const ResearchModeIndicator: FC = () => {
  const researchMode = useLLM(state => state.researchMode);
  const model = useLLM(state => state.model);
  const openModal = useAdvancedAISettings(s => s.openModal);
  const compact = useStatusLineCompact();
  // The cost indicator's orange is too pale to read as 12px text on a light page.
  const warningOrange = useTheme().palette.mode === 'dark' ? orange[450] : orange[600];

  const enabledCount = useMemo(
    () => researchMode?.configurations?.filter(c => c.enabled).length ?? 0,
    [researchMode?.configurations]
  );

  if (!researchMode?.enabled || isImageModel(model)) return null;
  const noModels = (researchMode?.configurations?.length ?? 0) === 0;

  const tooltip = noModels
    ? 'No models to compare yet. Click to add them.'
    : `Comparing ${enabledCount} ${enabledCount === 1 ? 'model' : 'models'} in parallel. Click to change them.`;

  const label = noModels ? 'Research mode' : `Research mode (${enabledCount})`;
  // Out of room on the status line: the flask and the count (just the flask without models).
  const shown = compact ? (noModels ? null : String(enabledCount)) : label;

  return (
    <Tooltip title={compact ? `${label}. ${tooltip}` : tooltip} placement="top" variant="soft">
      {/* Framed like the chat's files on the composer's status line (NotebookFilesChip,
          ComposerStatusLine); orange, like the model cost indicator, only while no model is set up
          to compare. */}
      <Button
        size="sm"
        variant="plain"
        color={noModels ? 'warning' : 'neutral'}
        data-testid="research-mode-status-btn"
        aria-label={compact ? label : undefined}
        onClick={() => openModal('research-mode')}
        startDecorator={<ScienceIcon sx={{ fontSize: 14, color: 'inherit' }} />}
        sx={statusPillSx(noModels ? warningOrange : undefined)}
      >
        {shown}
      </Button>
    </Tooltip>
  );
};

export default ResearchModeIndicator;
