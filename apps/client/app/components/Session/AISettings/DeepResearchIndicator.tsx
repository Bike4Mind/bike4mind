import { FC } from 'react';
import { Button, Tooltip } from '@mui/joy';
import ScienceIcon from '@mui/icons-material/Science';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { orange } from '@client/app/utils/themes/colors';
import {
  STATUS_ITEM_HEIGHT,
  useStatusLineCompact,
} from '@client/app/components/Session/SessionBottom/ComposerStatusLine';
import { useActiveTools } from './useActiveTools';

const LABEL = 'Deep Research on';
const TOOLTIP =
  'Every message in this chat runs Deep Research, which takes longer and uses more credits. Click to turn it off.';

/**
 * Standing reminder on the composer's status line (ComposerStatusLine) while Deep Research is on, since
 * it stays on for every message in the chat. Same shape as ResearchModeIndicator, in the cost orange.
 */
const DeepResearchIndicator: FC = () => {
  const { currentSession } = useSessions();
  const { isDeepResearchLive } = useActiveTools(currentSession);
  const tools = useLLM(state => state.tools);
  const { setState: setLLM } = useLLM;
  const compact = useStatusLineCompact();

  if (!isDeepResearchLive) return null;

  return (
    <Tooltip title={compact ? `${LABEL}. ${TOOLTIP}` : TOOLTIP} placement="top" variant="soft">
      <Button
        size="sm"
        variant="plain"
        data-testid="deep-research-status-btn"
        aria-label={compact ? `${LABEL}. Turn off` : undefined}
        onClick={() => setLLM({ tools: tools.filter(tool => tool !== 'deep_research') })}
        startDecorator={<ScienceIcon sx={{ fontSize: 14, color: 'inherit' }} />}
        sx={{
          height: STATUS_ITEM_HEIGHT,
          minHeight: STATUS_ITEM_HEIGHT,
          minWidth: STATUS_ITEM_HEIGHT,
          px: 0.75,
          gap: 0.25,
          borderRadius: '6px',
          whiteSpace: 'nowrap',
          fontSize: '12px',
          fontWeight: 400,
          // The cost orange of the model cost indicator, on the same neutral hover wash as the other items.
          '--variant-plainColor': orange[450],
          '--variant-plainHoverColor': orange[450],
          '--variant-plainHoverBg': 'var(--joy-palette-neutral-plainHoverBg)',
          '--variant-plainActiveBg': 'var(--joy-palette-neutral-plainActiveBg)',
        }}
      >
        {compact ? null : LABEL}
      </Button>
    </Tooltip>
  );
};

export default DeepResearchIndicator;
