import { useContext } from 'react';
import { Button, Tooltip } from '@mui/joy';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import type { ProductionAction } from '@bike4mind/common';
import { formatAnswerCost, formatAnswerCostAmount } from '@client/app/utils/formatCredits';
import { ProductionActionsContext, isSameAction } from './productionActionsContext';

type ProductionActionButtonProps = {
  action: ProductionAction;
  label: string;
  testId: string;
  /** Why this item cannot take the action yet, e.g. a shot with no prompt; the button is disabled with this reason. */
  unavailableReason?: string;
};

/**
 * A one-click AI action with its estimated cost. Renders nothing outside a ProductionActionsContext; otherwise it is
 * never hidden, only disabled with its reason in the tooltip. A lock (Direct editing, unsaved edits) is named before
 * the item's own reason, since it is temporary and nothing can run until it clears.
 */
const ProductionActionButton = ({ action, label, testId, unavailableReason }: ProductionActionButtonProps) => {
  const actions = useContext(ProductionActionsContext);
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
          variant="soft"
          color="primary"
          startDecorator={<AutoAwesomeIcon fontSize="small" />}
          loading={isRunning}
          loadingPosition="start"
          disabled={reason !== undefined}
          onClick={() => void actions.run(action)}
          data-testid={testId}
        >
          {label}
          {credits !== null && ` (~${formatAnswerCostAmount(credits)})`}
        </Button>
      </span>
    </Tooltip>
  );
};

export default ProductionActionButton;
