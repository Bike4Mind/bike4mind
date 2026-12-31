import React, { useEffect } from 'react';
import { Box, Button, Stack, Typography } from '@mui/joy';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import type { ModelInfo } from '@bike4mind/common';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { estimateAnswerCount, modelAnswerCost } from '@client/app/utils/creditEstimate';
import { trackUpsell } from '@client/app/utils/funnelEvents';

/** GA4 `surface` for the paid-plan group; stable, it is a report dimension. */
export const LOCKED_MODELS_SURFACE = 'locked_models';

/** The plan the rows offer: its name in reports and the monthly credits the estimates divide. */
export type LockedModelsPlan = { name: string; monthlyCredits: number };

type LockedModelsSectionProps = {
  models: ModelInfo[];
  /**
   * Opens the plans, with the model whose row was clicked (none from the group's own button). Omitted when there
   * is no in-app upgrade flow (billing off): the rows still explain why the models are locked.
   */
  onUpgrade?: (model?: ModelInfo) => void;
  plan: LockedModelsPlan;
};

type LockGroup = {
  reason: 'requires_paid_plan' | 'org_policy';
  heading: string;
  rowTitle: string;
  srReason: string;
};

const PAID_GROUP: LockGroup = {
  reason: 'requires_paid_plan',
  heading: 'Available on paid plans',
  rowTitle: 'Upgrade to a paid plan to use this model',
  srReason: '(requires a paid plan)',
};

const ORG_GROUP: LockGroup = {
  reason: 'org_policy',
  heading: 'Not allowed by your organization',
  rowTitle: 'Your organization does not allow this model',
  srReason: '(not allowed by your organization)',
};

/** Rounded-down answers a month of the plan buys on `model`, or null when there is no per-answer price to divide. */
function monthlyAnswersLabel(model: ModelInfo, monthlyCredits: number): string | null {
  const cost = modelAnswerCost(model);
  if (!cost) return null;
  const answers = estimateAnswerCount(monthlyCredits, cost.creditsPerAnswer);
  if (answers < 1) return null;
  return `About ${answers.toLocaleString('en-US')} ${answers === 1 ? 'answer' : 'answers'} a month`;
}

const ROW_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  paddingBlock: '6px',
  paddingInline: '4px',
} as const;

const InertRow = ({ group, model, testId }: { group: LockGroup; model: ModelInfo; testId: string }) => (
  <Box
    component="li"
    data-testid={testId}
    aria-disabled="true"
    title={group.rowTitle}
    sx={{ ...ROW_SX, cursor: 'not-allowed', opacity: 0.6 }}
  >
    <LockOutlinedIcon sx={{ fontSize: '16px', color: 'text.tertiary' }} />
    <Typography level="body-sm" sx={{ color: 'text.secondary' }} noWrap>
      {model.name}
    </Typography>
    <Box component="span" sx={visuallyHidden}>
      {group.srReason}
    </Box>
  </Box>
);

const OfferRow = ({
  model,
  testId,
  answers,
  onSelect,
}: {
  model: ModelInfo;
  testId: string;
  answers: string | null;
  onSelect: () => void;
}) => (
  <Box component="li" data-testid={testId}>
    <Button
      variant="plain"
      color="neutral"
      onClick={onSelect}
      data-testid={`${testId}-btn`}
      sx={{ ...ROW_SX, width: '100%', minHeight: '44px', borderRadius: '8px', textAlign: 'left', fontWeight: 400 }}
    >
      <LockOutlinedIcon sx={{ fontSize: '16px', color: 'text.tertiary', flexShrink: 0 }} />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography level="body-sm" sx={{ color: 'text.primary' }} noWrap>
          {model.name}
        </Typography>
        {answers && (
          <Typography level="body-xs" sx={{ color: 'text.tertiary' }} data-testid={`${testId}-estimate`}>
            {answers}
          </Typography>
        )}
      </Box>
      <Typography
        level="body-sm"
        sx={{ color: 'primary.plainColor', fontWeight: 500, flexShrink: 0 }}
        endDecorator={<ChevronRightIcon sx={{ fontSize: '18px' }} />}
      >
        Use with Pro
      </Typography>
    </Button>
  </Box>
);

const LockedGroup = ({
  group,
  models,
  onUpgrade,
  monthlyCredits = 0,
}: {
  group: LockGroup;
  models: ModelInfo[];
  onUpgrade?: (model?: ModelInfo) => void;
  monthlyCredits?: number;
}) => {
  const testIdPrefix = group.reason === 'org_policy' ? 'org-locked' : 'locked';
  const answersById = new Map(
    onUpgrade ? models.map(model => [model.id, monthlyAnswersLabel(model, monthlyCredits)] as const) : []
  );
  const hasEstimates = [...answersById.values()].some(Boolean);
  return (
    <Box
      data-testid={`${testIdPrefix}-models-section`}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        paddingInline: '8px',
        paddingBlock: '12px',
        borderTop: '1px solid',
        borderColor: 'divider',
      }}
    >
      <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <LockOutlinedIcon sx={{ fontSize: '18px', color: 'text.tertiary' }} />
          <Typography level="h4" sx={{ color: 'text.primary', fontSize: '16px', fontWeight: 500 }}>
            {onUpgrade ? 'Included with Pro' : group.heading}
          </Typography>
        </Box>
        {onUpgrade && (
          <Button
            size="sm"
            variant="solid"
            color="primary"
            onClick={() => onUpgrade()}
            data-testid="locked-models-upgrade-btn"
          >
            Upgrade
          </Button>
        )}
      </Stack>
      {hasEstimates && (
        <Typography level="body-xs" sx={{ color: 'text.tertiary' }} data-testid="locked-models-estimate-note">
          Estimates are for typical answers. Long chats, files and images use more.
        </Typography>
      )}
      <Box component="ul" sx={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' }}>
        {models.map(model => {
          const testId = `${testIdPrefix}-model-row-${model.id}`;
          return onUpgrade ? (
            <OfferRow
              key={model.id}
              model={model}
              testId={testId}
              answers={answersById.get(model.id) ?? null}
              onSelect={() => onUpgrade(model)}
            />
          ) : (
            <InertRow key={model.id} group={group} model={model} testId={testId} />
          );
        })}
      </Box>
    </Box>
  );
};

/**
 * Models the caller can see but not pick (see ModelInfo.access), grouped by why. A paid-plan row opens the plans
 * for that model; nothing here sets the session model. Org rows stay inert: no plan lifts an org lock.
 */
const LockedModelsSection = ({ models, onUpgrade, plan }: LockedModelsSectionProps) => {
  const orgLocked = models.filter(model => model.access?.reason === 'org_policy');
  const paidLocked = models.filter(model => model.access?.reason !== 'org_policy');
  const showsOffer = paidLocked.length > 0 && !!onUpgrade;

  useEffect(() => {
    if (showsOffer)
      trackUpsell('impression', { surface: LOCKED_MODELS_SURFACE, trigger: 'locked_model', plan: plan.name });
  }, [showsOffer, plan.name]);

  const handleUpgrade =
    onUpgrade &&
    ((model?: ModelInfo) => {
      trackUpsell('click', {
        surface: LOCKED_MODELS_SURFACE,
        trigger: 'locked_model',
        plan: plan.name,
        model: model?.id,
      });
      onUpgrade(model);
    });

  return (
    <>
      {paidLocked.length > 0 && (
        <LockedGroup
          group={PAID_GROUP}
          models={paidLocked}
          onUpgrade={handleUpgrade}
          monthlyCredits={plan.monthlyCredits}
        />
      )}
      {orgLocked.length > 0 && <LockedGroup group={ORG_GROUP} models={orgLocked} />}
    </>
  );
};

export default LockedModelsSection;
