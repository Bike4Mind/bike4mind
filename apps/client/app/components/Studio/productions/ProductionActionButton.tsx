import { useContext, useId } from 'react';
import { Box, Button, Tooltip } from '@mui/joy';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import type { ProductionAction } from '@bike4mind/common';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { formatAnswerCost, formatAnswerCostAmount } from '@client/app/utils/formatCredits';
import { ProductionActionsContext, isSameAction } from './productionActionsContext';

type ProductionActionButtonProps = {
  action: ProductionAction;
  label: string;
  testId: string;
  /** Why this item cannot take the action yet, e.g. a shot with no prompt; the button is disabled with this reason. */
  unavailableReason?: string;
  /** A small plain button for a timeline lane header; the cost stays in the tooltip. */
  compact?: boolean;
};

/**
 * A one-click AI action with its estimated cost. Renders nothing outside a ProductionActionsContext; otherwise it is
 * never hidden, only disabled with its reason in the tooltip. A lock (Direct editing, unsaved edits) is named before
 * the item's own reason, since it is temporary and nothing can run until it clears.
 */
const ProductionActionButton = ({
  action,
  label,
  testId,
  unavailableReason,
  compact = false,
}: ProductionActionButtonProps) => {
  const actions = useContext(ProductionActionsContext);
  const reasonId = useId();
  if (!actions) return null;
  const isRunning = actions.running !== null && isSameAction(actions.running, action);
  const credits = actions.creditsFor(action);
  const reason =
    actions.blockedReason ??
    unavailableReason ??
    (actions.running && !isRunning ? 'Another AI action is running' : undefined);
  const cost = credits === null ? 'Cost estimate unavailable' : `Estimated cost: ~${formatAnswerCost(credits)}`;
  return (
    <Tooltip title={isRunning ? 'Generating...' : (reason ?? cost)}>
      <span>
        <Button
          size="sm"
          variant={compact ? 'plain' : 'soft'}
          color="primary"
          startDecorator={<AutoAwesomeIcon sx={{ fontSize: compact ? 14 : 20 }} />}
          sx={compact ? { minHeight: 24, px: 0.75, fontSize: '12px', gap: 0.25 } : undefined}
          loading={isRunning}
          loadingPosition="start"
          disabled={reason !== undefined}
          aria-describedby={reason === undefined ? undefined : reasonId}
          onClick={() => void actions.run(action)}
          data-testid={testId}
        >
          {label}
          {!compact && credits !== null && ` (~${formatAnswerCostAmount(credits)})`}
        </Button>
        {/* The tooltip needs a hover, so the reason is also here for screen readers. */}
        {reason !== undefined && (
          <Box component="span" id={reasonId} sx={visuallyHidden}>
            {reason}
          </Box>
        )}
      </span>
    </Tooltip>
  );
};

export default ProductionActionButton;
