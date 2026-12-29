import { useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Alert,
  Box,
  Button,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Option,
  Select,
  Stack,
  Textarea,
  Tooltip,
  Typography,
} from '@mui/joy';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { InlineBar, StatusChip } from '../../shared';
import type { CampaignBonus } from '@client/app/hooks/data/gearPromotions';
import { browserTimeZone, formatCampaignShort, formatLocalEquivalent, sameOffsetAt } from '@bike4mind/common';
import {
  VOICE_ACTION,
  MAX_CLAIM_GRACE_DAYS,
  actionCopy,
  bonusLink,
  claimByOf,
  effectiveStatus,
  formatCredits,
  formatNumber,
  formatWindow,
  instantOf,
  isEditable,
  isRunning,
  maxSpendOf,
  maxSpendWorking,
  overSpendLimitText,
  statusOf,
  timeZoneOptions,
  type BonusForm,
  type FieldErrors,
} from './rewardModel';

export const SEND_PERMISSION_REASON = 'Activating a bonus needs the email send permission.';
export const SAVE_FIRST_REASON = 'Save the bonus before activating it.';
export const ZONE_LOCKED_HELPER = "Time zone can't be changed once the bonus is active.";

/** "= Sat Dec 26, 1:59 PM your time (GMT+8)", or null when the admin's zone keeps the same clock. */
function localEquivalent(wallTime: string, timeZone: string): string | null {
  const instant = instantOf(wallTime, timeZone);
  if (!instant) return null;
  const local = browserTimeZone();
  return sameOffsetAt(instant, timeZone, local) ? null : `= ${formatLocalEquivalent(instant, local)}`;
}

/** A control the admin cannot use right now, with the reason on hover and focus. */
function Gated({ reason, children }: { reason: string | null; children: (disabled: boolean) => ReactNode }) {
  if (!reason) return <>{children(false)}</>;
  return (
    <Tooltip title={reason}>
      {/* A disabled button fires no pointer events, so the tooltip needs a focusable wrapper. */}
      <span tabIndex={0} aria-label={reason} data-testid="email-job-reward-blocked-action">
        {children(true)}
      </span>
    </Tooltip>
  );
}

function Optional() {
  return (
    <Typography component="span" level="body-xs" sx={{ color: 'admin.inkMuted', fontWeight: 'normal', ml: 1 }}>
      optional
    </Typography>
  );
}

function Fact({
  label,
  children,
  testId,
  staff = 0,
}: {
  label: string;
  children: ReactNode;
  testId: string;
  /** How many of the figure are staff; shown only when there are any. */
  staff?: number;
}) {
  return (
    <Stack gap={0.25} sx={{ minWidth: 0 }}>
      <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
        {label}
      </Typography>
      <Typography level="title-sm" data-testid={testId} sx={{ fontVariantNumeric: 'tabular-nums', color: 'admin.ink' }}>
        {children}
      </Typography>
      {staff > 0 && (
        <Typography
          level="body-xs"
          data-testid={`${testId}-staff`}
          sx={{ fontVariantNumeric: 'tabular-nums', color: 'admin.inkMuted' }}
        >
          {`${formatNumber(staff)} staff`}
        </Typography>
      )}
    </Stack>
  );
}

function CopyLinkButton({ value }: { value: string }) {
  const [copied, setCopied] = useState<'idle' | 'copied' | 'error'>('idle');
  return (
    <Button
      size="sm"
      variant="outlined"
      color="neutral"
      data-testid="email-job-reward-copy-link-btn"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied('copied');
        } catch {
          setCopied('error');
        }
      }}
    >
      {copied === 'copied' ? 'Copied' : copied === 'error' ? 'Copy failed' : 'Copy link'}
    </Button>
  );
}

export type BonusCardProps = {
  /** Undefined for a bonus added here and not saved yet. */
  bonus?: CampaignBonus;
  form: BonusForm;
  dirty: boolean;
  expanded: boolean;
  onToggle: () => void;
  onChange: (form: BonusForm) => void;
  errors: FieldErrors;
  error?: string;
  /** People the bonus is offered to when nothing narrows it (the campaign's recipients). */
  recipients: number;
  actions: string[];
  /** The platform's most credits per person; null when this admin cannot read it. */
  maxAmount: number | null;
  /** The most one bonus may spend in all; null when unknown or off. */
  maxPool: number | null;
  /** Missing email:manage: every field and Remove are read-only. */
  readOnly: boolean;
  /** Missing email:send: why status buttons are off, else null. */
  sendBlockedReason: string | null;
  pending: boolean;
  origin: string;
  onActivate: () => void;
  onPause: () => void;
  onResume: () => void;
  onEnd: () => void;
  onRemove: () => void;
};

export function BonusCard({
  bonus,
  form,
  dirty,
  expanded,
  onToggle,
  onChange,
  errors,
  error,
  recipients,
  actions,
  maxAmount,
  maxPool,
  readOnly,
  sendBlockedReason,
  pending,
  origin,
  onActivate,
  onPause,
  onResume,
  onEnd,
  onRemove,
}: BonusCardProps) {
  const status = bonus ? effectiveStatus(bonus) : 'draft';
  const testId = bonus ? `email-job-reward-bonus-${bonus.id}` : 'email-job-reward-bonus-new';
  const copy = actionCopy(form.action);
  // A saved bonus shows the server's cap until its inputs change; then the form's live figure.
  const live = maxSpendOf(form, bonus?.stats.recipients ?? recipients, bonus?.stats.paidCredits ?? 0);
  const maxSpend = bonus && !dirty ? bonus.stats.maxSpend : live.maxSpend;
  // The server checks its limit when a bonus starts, and when a new first N raises a running one's max spend.
  const firstNChanged = form.firstN.trim() !== String(bonus?.firstN ?? '');
  const limitApplies =
    status === 'draft' || (isRunning(status) && firstNChanged && maxSpend > (bonus?.stats.maxSpend ?? 0));
  const maxSpendError =
    errors.maxSpend ??
    (limitApplies && live.amount > 0 && maxPool !== null && maxSpend > maxPool
      ? overSpendLimitText(maxSpend, maxPool)
      : null);
  const chip = bonus ? statusOf(bonus) : { tone: 'neutral' as const, label: 'Draft' };
  const fullyClaimed = Boolean(bonus?.stats.fullyClaimed && isRunning(status));
  const editable = (field: keyof BonusForm) => !readOnly && isEditable(status, field);
  const lockedHelper = (field: keyof BonusForm) =>
    isRunning(status) && !isEditable(status, field) ? `Locked while the bonus is ${status}.` : null;
  const amountHelper =
    errors.amount ??
    lockedHelper('amount') ??
    (status === 'draft' && maxAmount !== null ? `Up to ${formatCredits(maxAmount)}.` : null);
  const set = (field: keyof BonusForm) => (value: string) => onChange({ ...form, [field]: value });

  const meta = [
    live.amount ? formatCredits(live.amount) : null,
    form.firstN.trim() ? `first ${formatNumber(Number(form.firstN))} people` : 'everyone who qualifies',
    !expanded && status === 'draft' && live.amount ? `max ${formatNumber(maxSpend)}` : null,
    bonus ? formatWindow(bonus.startsAt, bonus.endsAt, bonus.timeZone) : null,
  ].filter(Boolean);

  const activateReason = sendBlockedReason ?? (dirty || !bonus ? SAVE_FIRST_REASON : null);
  const onHeaderKey = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onToggle();
    }
  };

  return (
    <Box
      data-testid="email-job-reward-bonus"
      data-status={status}
      sx={{ border: '1px solid', borderColor: 'admin.border', borderRadius: 'sm', bgcolor: 'admin.surface' }}
    >
      <Stack
        direction="row"
        alignItems="center"
        gap={1}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={onToggle}
        onKeyDown={onHeaderKey}
        data-testid={`${testId}-header`}
        sx={{ px: 2, py: 1.5, cursor: 'pointer', flexWrap: 'wrap', borderRadius: 'sm' }}
      >
        <Typography level="title-sm" sx={{ flex: 1, minWidth: 0, color: 'admin.ink' }}>
          {copy.name}
          <Typography component="span" level="body-sm" sx={{ color: 'admin.inkMuted', fontWeight: 'normal' }}>
            {meta.map(part => ` \u00b7 ${part}`).join('')}
          </Typography>
        </Typography>
        {dirty && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            Unsaved
          </Typography>
        )}
        <StatusChip tone={chip.tone} label={chip.label} data-testid={`${testId}-status`} />
        {status === 'draft' && !readOnly && (
          <Gated reason={activateReason}>
            {disabled => (
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                disabled={disabled || pending}
                data-testid="email-job-reward-activate-btn"
                onClick={event => {
                  event.stopPropagation();
                  onActivate();
                }}
              >
                Activate
              </Button>
            )}
          </Gated>
        )}
        <ExpandMoreIcon
          aria-hidden
          sx={{
            color: 'admin.inkMuted',
            transform: expanded ? 'rotate(180deg)' : 'none',
            transition: 'transform 0.15s',
          }}
        />
      </Stack>

      {expanded && (
        <Stack gap={2} sx={{ px: 2, pb: 2, pt: 2, borderTop: '1px solid', borderColor: 'admin.border' }}>
          {status === 'ended' && (
            <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid={`${testId}-ended-note`}>
              This bonus has ended, so its settings can no longer change.
            </Typography>
          )}
          {error && (
            <Alert color="danger" variant="soft" data-testid={`${testId}-error`}>
              {error}
            </Alert>
          )}

          <FormControl error={Boolean(errors.action)}>
            <FormLabel>Action</FormLabel>
            <Select
              value={form.action}
              disabled={!editable('action')}
              onChange={(_, value) => value && set('action')(value)}
              slotProps={{ button: { 'aria-label': 'Action' } }}
              data-testid="email-job-reward-action-select"
            >
              {actions.map(action => (
                <Option key={action} value={action}>
                  {actionCopy(action).option}
                </Option>
              ))}
            </Select>
            <FormHelperText>
              {errors.action ??
                lockedHelper('action') ??
                (status === 'draft' ? 'Only actions the server can verify are listed.' : null)}
            </FormHelperText>
          </FormControl>

          <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' } }}>
            <FormControl error={Boolean(errors.amount)}>
              <FormLabel>Bonus per person</FormLabel>
              <Input
                type="number"
                value={form.amount}
                disabled={!editable('amount')}
                onChange={event => set('amount')(event.target.value)}
                endDecorator="credits"
                slotProps={{
                  input: {
                    min: 1,
                    step: 1,
                    'aria-label': 'Bonus per person',
                    'data-testid': 'email-job-reward-amount-input',
                  },
                }}
              />
              {amountHelper && (
                <FormHelperText data-testid="email-job-reward-amount-helper">{amountHelper}</FormHelperText>
              )}
            </FormControl>
            <FormControl error={Boolean(errors.firstN)}>
              <FormLabel>
                Limit to the first N people
                <Optional />
              </FormLabel>
              <Input
                type="number"
                value={form.firstN}
                placeholder="Everyone who qualifies"
                disabled={!editable('firstN')}
                onChange={event => set('firstN')(event.target.value)}
                endDecorator="people"
                slotProps={{
                  input: {
                    min: 1,
                    step: 1,
                    'aria-label': 'Limit to the first N people',
                    'data-testid': 'email-job-reward-first-n-input',
                  },
                }}
              />
              <FormHelperText>
                {errors.firstN ??
                  (status === 'ended' ? null : 'Set it for an early-bird offer. Can be raised while active.')}
              </FormHelperText>
            </FormControl>
          </Box>

          <Stack
            direction="row"
            alignItems="baseline"
            justifyContent="space-between"
            gap={1}
            flexWrap="wrap"
            sx={{
              p: 1.5,
              borderRadius: 'sm',
              bgcolor: 'admin.surfaceSubtle',
              border: '1px solid',
              borderColor: 'admin.border',
            }}
          >
            <Typography level="body-sm" sx={{ color: 'admin.inkSecondary' }}>
              Max spend for this bonus
            </Typography>
            <Typography
              level="body-sm"
              data-testid="email-job-reward-bonus-max-spend"
              sx={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {live.amount ? (
                <>
                  <Typography component="span" level="title-md" sx={{ color: 'admin.ink' }}>
                    {formatCredits(maxSpend)}
                  </Typography>{' '}
                  <Typography component="span" sx={{ color: 'admin.inkMuted' }}>
                    {maxSpendWorking(live)}
                  </Typography>
                </>
              ) : (
                <Typography component="span" sx={{ color: 'admin.inkMuted' }}>
                  Set the bonus per person to see it.
                </Typography>
              )}
            </Typography>
          </Stack>
          {maxSpendError && (
            <Typography level="body-sm" color="danger" data-testid={`${testId}-max-spend-error`}>
              {maxSpendError}
            </Typography>
          )}

          <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' } }}>
            <FormControl error={Boolean(errors.timeZone)} sx={{ gridColumn: '1 / -1' }}>
              <FormLabel>Time zone</FormLabel>
              <Select
                value={form.timeZone}
                disabled={!editable('timeZone')}
                onChange={(_, value) => value && set('timeZone')(value)}
                slotProps={{ button: { 'aria-label': 'Time zone' }, listbox: { sx: { maxHeight: '20rem' } } }}
                data-testid="email-job-reward-timezone-select"
              >
                {timeZoneOptions(form.timeZone).map(option => (
                  <Option key={option.value} value={option.value}>
                    {option.label}
                  </Option>
                ))}
              </Select>
              <FormHelperText>
                {errors.timeZone ??
                  (isRunning(status) || status === 'ended'
                    ? ZONE_LOCKED_HELPER
                    : 'Starts, Ends and the claim deadline are in this zone.')}
              </FormHelperText>
            </FormControl>
            <FormControl error={Boolean(errors.startsAt)}>
              <FormLabel>Starts</FormLabel>
              <Input
                type="datetime-local"
                value={form.startsAt}
                disabled={!editable('startsAt')}
                onChange={event => set('startsAt')(event.target.value)}
                slotProps={{ input: { 'aria-label': 'Starts', 'data-testid': 'email-job-reward-starts-input' } }}
              />
              <FormHelperText>
                {errors.startsAt ??
                  lockedHelper('startsAt') ??
                  (status === 'draft' ? 'Leave empty to start when the campaign is sent.' : null)}
              </FormHelperText>
              {form.startsAt && localEquivalent(form.startsAt, form.timeZone) && (
                <FormHelperText data-testid="email-job-reward-starts-local">
                  {localEquivalent(form.startsAt, form.timeZone)}
                </FormHelperText>
              )}
            </FormControl>
            <FormControl error={Boolean(errors.endsAt)}>
              <FormLabel>Ends</FormLabel>
              <Input
                type="datetime-local"
                value={form.endsAt}
                disabled={!editable('endsAt')}
                onChange={event => set('endsAt')(event.target.value)}
                slotProps={{ input: { 'aria-label': 'Ends', 'data-testid': 'email-job-reward-ends-input' } }}
              />
              {(errors.endsAt || isRunning(status)) && (
                <FormHelperText>{errors.endsAt ?? `Can be extended while ${status}.`}</FormHelperText>
              )}
              {form.endsAt && localEquivalent(form.endsAt, form.timeZone) && (
                <FormHelperText data-testid="email-job-reward-ends-local">
                  {localEquivalent(form.endsAt, form.timeZone)}
                </FormHelperText>
              )}
            </FormControl>
            <FormControl error={Boolean(errors.claimGraceDays)}>
              <FormLabel>Claim period after Ends</FormLabel>
              <Input
                type="number"
                value={form.claimGraceDays}
                disabled={!editable('claimGraceDays')}
                onChange={event => set('claimGraceDays')(event.target.value)}
                endDecorator="days"
                slotProps={{
                  input: {
                    min: 0,
                    max: MAX_CLAIM_GRACE_DAYS,
                    'aria-label': 'Claim period after Ends',
                    'data-testid': 'email-job-reward-claim-grace-input',
                  },
                }}
              />
              <FormHelperText data-testid="email-job-reward-claim-by">
                {errors.claimGraceDays ??
                  (() => {
                    const claimBy = claimByOf(form);
                    return claimBy
                      ? `The call must end before Ends; claims are accepted until ${formatCampaignShort(claimBy, form.timeZone)}.`
                      : null;
                  })()}
              </FormHelperText>
            </FormControl>
          </Box>

          <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' } }}>
            {form.action === VOICE_ACTION && (
              <FormControl error={Boolean(errors.minSeconds)}>
                <FormLabel>Minimum call length</FormLabel>
                <Input
                  type="number"
                  value={form.minSeconds}
                  placeholder="Platform default"
                  disabled={!editable('minSeconds')}
                  onChange={event => set('minSeconds')(event.target.value)}
                  endDecorator="seconds"
                  slotProps={{
                    input: {
                      min: 1,
                      max: 3600,
                      step: 1,
                      'aria-label': 'Minimum call length',
                      'data-testid': 'email-job-reward-min-seconds-input',
                    },
                  }}
                />
                {(errors.minSeconds ?? lockedHelper('minSeconds')) && (
                  <FormHelperText>{errors.minSeconds ?? lockedHelper('minSeconds')}</FormHelperText>
                )}
              </FormControl>
            )}
            {/* On the control: inside one, Joy's Textarea ignores its own `disabled`. */}
            <FormControl error={Boolean(errors.blurb)} disabled={!editable('blurb')}>
              <FormLabel>Card text</FormLabel>
              <Textarea
                minRows={1}
                maxRows={4}
                value={form.blurb}
                onChange={event => set('blurb')(event.target.value)}
                slotProps={{
                  textarea: {
                    maxLength: 200,
                    'aria-label': 'Card text',
                    'data-testid': 'email-job-reward-blurb-input',
                  },
                }}
              />
              <FormHelperText>{errors.blurb ?? 'Shown on the gear card and the banner.'}</FormHelperText>
            </FormControl>
          </Box>

          <Stack gap={0.5}>
            <Typography level="title-sm">Call-to-action link</Typography>
            {bonus ? (
              <>
                <Stack direction="row" alignItems="center" gap={1} justifyContent="space-between">
                  <Typography
                    level="body-sm"
                    data-testid="email-job-reward-link"
                    sx={{ fontFamily: 'code', overflowWrap: 'anywhere', color: 'admin.ink' }}
                  >
                    {bonusLink(origin, bonus.key)}
                  </Typography>
                  <CopyLinkButton value={bonusLink(origin, bonus.key)} />
                </Stack>
                <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
                  {`{{gearLink}} in the template becomes the first bonus's link; {{gearLink:${bonus.key}}} names this one.`}
                </Typography>
              </>
            ) : (
              <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
                Save the bonus to get its link.
              </Typography>
            )}
          </Stack>

          {bonus && status !== 'draft' && (
            <Box
              data-testid={`${testId}-stats`}
              sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: 'repeat(2, 1fr)', sm: 'repeat(5, 1fr)' } }}
            >
              <Fact label="Recipients" testId="email-job-reward-stat-recipients" staff={bonus.stats.recipientsStaff}>
                {formatNumber(bonus.stats.recipients)}
              </Fact>
              <Fact label="Clicks" testId="email-job-reward-stat-clicks">
                {formatNumber(bonus.stats.clicks)}
              </Fact>
              <Fact label="Claims" testId="email-job-reward-stat-claims" staff={bonus.stats.claimsStaff}>
                {formatNumber(bonus.stats.claims)}
              </Fact>
              <Fact label="Queued" testId="email-job-reward-stat-queued">
                {formatNumber(bonus.stats.queued)}
              </Fact>
              <Stack gap={0.5}>
                <Fact label="Paid so far" testId="email-job-reward-stat-paid">
                  {`${formatNumber(bonus.stats.paidCredits)} / ${formatNumber(bonus.stats.maxSpend)}`}
                </Fact>
                <InlineBar value={bonus.stats.paidCredits} max={bonus.stats.maxSpend} />
              </Stack>
            </Box>
          )}

          {!readOnly && (
            <Stack direction="row" justifyContent="flex-end" gap={1} flexWrap="wrap">
              {status === 'draft' && (
                <Button
                  variant="outlined"
                  color="neutral"
                  disabled={pending}
                  onClick={onRemove}
                  data-testid="email-job-reward-remove-btn"
                >
                  Remove bonus
                </Button>
              )}
              {isRunning(status) && !fullyClaimed && (
                <>
                  <Gated reason={sendBlockedReason}>
                    {disabled =>
                      status === 'active' ? (
                        <Button
                          variant="outlined"
                          color="neutral"
                          disabled={disabled || pending}
                          onClick={onPause}
                          data-testid="email-job-reward-pause-btn"
                        >
                          Pause bonus
                        </Button>
                      ) : (
                        <Button
                          variant="outlined"
                          color="neutral"
                          disabled={disabled || pending}
                          onClick={onResume}
                          data-testid="email-job-reward-resume-btn"
                        >
                          Resume bonus
                        </Button>
                      )
                    }
                  </Gated>
                  <Gated reason={sendBlockedReason}>
                    {disabled => (
                      <Button
                        variant="outlined"
                        color="danger"
                        disabled={disabled || pending}
                        onClick={onEnd}
                        data-testid="email-job-reward-end-btn"
                      >
                        End bonus
                      </Button>
                    )}
                  </Gated>
                </>
              )}
            </Stack>
          )}
        </Stack>
      )}
    </Box>
  );
}
