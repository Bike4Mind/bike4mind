import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Divider,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Stack,
  Typography,
} from '@mui/joy';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { isAxiosError } from 'axios';
import {
  DEFAULT_CAMPAIGN_TIME_ZONE,
  EMAIL_CAMPAIGNS_BROAD_SEND,
  EMAIL_CAMPAIGNS_MANAGE,
  formatCampaignDeadline,
  formatCampaignShort,
  hasAdminPermission,
  meetsAdminPermissionRequirement,
  settingsMap,
} from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { getErrorMessage } from '@client/app/utils/error';
import {
  useCampaignBonuses,
  useCreateCampaignBonus,
  useRemoveCampaignBonus,
  useSetCampaignBonusCeiling,
  useTransitionCampaignBonus,
  useUpdateCampaignBonus,
  type CampaignBonus,
  type CampaignRef,
} from '@client/app/hooks/data/gearPromotions';
import { useSettingsFromServer } from '@client/app/hooks/data/settings';
import { ActionDialog, ErrorState, LoadingState, StatusChip, useUndoToast } from '../../shared';
import { BonusCard, SEND_PERMISSION_REASON } from './BonusCard';
import {
  actionCopy,
  createBody,
  effectiveStatus,
  formFieldOf,
  formFromBonus,
  formatCredits,
  formatNumber,
  isRunning,
  maxSpendOf,
  newBonusForm,
  patchBody,
  sameForm,
  validateForm,
  type BonusForm,
  type FieldErrors,
} from './rewardModel';

export type RewardSectionHandle = {
  /** Saves every changed bonus and the ceiling; resolves false when any of it was refused. */
  save: () => Promise<boolean>;
};

type NewDraft = { tempId: string; form: BonusForm };
/** `recount`: the server's own figures after it refused a stale max spend at activation. */
type Confirm = {
  kind: 'activate' | 'end';
  bonus: CampaignBonus;
  recount?: { maxSpend: number; recipients: number; recipientsStaff: number };
};

const GEAR_PROMOTION_FIELD_LOCKED = 'gear_promotion_field_locked';

/** The 400's `field` and the 409 lock code the admin API attaches to its error body. */
function serverErrorOf(error: unknown): {
  message: string;
  field: unknown;
  code: unknown;
  body: Record<string, unknown>;
} {
  const data: unknown = isAxiosError(error) ? error.response?.data : undefined;
  const body = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  return { message: getErrorMessage(error), field: body.field, code: body.errorCode, body };
}

/**
 * The platform's limits on one bonus, each null while unknown or off. The settings read leaves these rows
 * out for an admin without `settings:manage`, so a default must not be shown to them as the limit.
 */
function useBonusLimits(): { maxAmount: number | null; maxPool: number | null } {
  const { currentUser } = useUser();
  const { data: settings } = useSettingsFromServer();
  if (!settings || !hasAdminPermission(currentUser, 'settings:manage')) return { maxAmount: null, maxPool: null };
  const limitOf = (name: 'gearPromotionMaxCredits' | 'gearPromotionMaxPool') => {
    const stored = settings.find(setting => setting.settingName === name)?.settingValue;
    const limit = Number(stored ?? settingsMap[name].defaultValue);
    return Number.isFinite(limit) && limit > 0 ? limit : null;
  };
  return { maxAmount: limitOf('gearPromotionMaxCredits'), maxPool: limitOf('gearPromotionMaxPool') };
}

const ceilingText = (value: number | null) => (value === null ? '' : String(value));

export function RewardSection({
  campaignId,
  campaignName,
  recipientEstimate = 0,
  onDirtyChange,
  onRaisedMaxSpendChange,
  scrollIntoView = false,
  ref,
}: {
  /** Undefined while the campaign itself is not saved yet. */
  campaignId?: string;
  campaignName: string;
  /** The page's audience preview, for a new bonus's max spend before the server has counted. */
  recipientEstimate?: number;
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * The new max spend, summed, of running bonuses whose unsaved edit raises it; null when none does.
   * The host's Save shows it, since a raise on a running bonus saves without a typed confirm.
   */
  onRaisedMaxSpendChange?: (maxSpend: number | null) => void;
  /** Scrolls the section to the top once its bonuses load, for a link that opens the campaign here. */
  scrollIntoView?: boolean;
  ref?: Ref<RewardSectionHandle>;
}) {
  const campaignRef = useMemo<CampaignRef | null>(
    () => (campaignId ? { channel: 'email', id: campaignId } : null),
    [campaignId]
  );
  const writeRef = campaignRef ?? { channel: 'email' as const, id: '' };
  const query = useCampaignBonuses(campaignRef);
  const sectionRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef(false);
  useEffect(() => {
    if (!scrollIntoView || scrolled.current || !query.data) return;
    scrolled.current = true;
    sectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [scrollIntoView, query.data]);
  const createBonus = useCreateCampaignBonus(writeRef);
  const updateBonus = useUpdateCampaignBonus(writeRef);
  const removeBonus = useRemoveCampaignBonus(writeRef);
  const transition = useTransitionCampaignBonus(writeRef);
  const setCeiling = useSetCampaignBonusCeiling(writeRef);
  const showUndoToast = useUndoToast();

  const { currentUser } = useUser();
  const canManage = meetsAdminPermissionRequirement(currentUser, EMAIL_CAMPAIGNS_MANAGE);
  const canSend = meetsAdminPermissionRequirement(currentUser, EMAIL_CAMPAIGNS_BROAD_SEND);

  const { maxAmount, maxPool } = useBonusLimits();

  const [edits, setEdits] = useState<Record<string, BonusForm>>({});
  // Each edited bonus's form as it was when editing began. Save sends what changed since then, so a
  // field another admin changed meanwhile is not sent back as its stale value.
  const [editBases, setEditBases] = useState<Record<string, BonusForm>>({});
  const dropEdit = (id: string) => {
    setEdits(({ [id]: _dropped, ...rest }) => rest);
    setEditBases(({ [id]: _dropped, ...rest }) => rest);
  };
  const [drafts, setDrafts] = useState<NewDraft[]>([]);
  const [ceiling, setCeilingInput] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [fieldErrors, setFieldErrors] = useState<Record<string, FieldErrors>>({});
  const [bonusErrors, setBonusErrors] = useState<Record<string, string>>({});
  const [ceilingError, setCeilingError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [nextTempId, setNextTempId] = useState(1);

  const data = query.data;
  const bonuses = useMemo(() => data?.bonuses ?? [], [data]);
  const savedCeiling = ceilingText(data?.summary.perPersonMaxCredits ?? null);
  const campaignRecipients = data?.summary.recipients || recipientEstimate;
  const actions = useMemo(() => data?.actions.map(entry => entry.action) ?? [], [data]);

  // An edit left on a bonus that has since ended can be neither saved nor changed back, so it is ignored.
  const editOf = useCallback(
    (bonus: CampaignBonus): BonusForm | undefined => (effectiveStatus(bonus) === 'ended' ? undefined : edits[bonus.id]),
    [edits]
  );
  const formOf = useCallback((bonus: CampaignBonus) => editOf(bonus) ?? formFromBonus(bonus), [editOf]);
  const isDirtyBonus = useCallback((bonus: CampaignBonus) => !sameForm(formOf(bonus), formFromBonus(bonus)), [formOf]);
  const ceilingDirty = ceiling !== null && ceiling.trim() !== savedCeiling;
  const dirty = drafts.length > 0 || ceilingDirty || bonuses.some(isDirtyBonus);

  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  const raisedMaxSpend = bonuses
    .filter(bonus => isRunning(bonus.status) && isDirtyBonus(bonus))
    .map(bonus => ({
      before: bonus.stats.maxSpend,
      after: maxSpendOf(formOf(bonus), bonus.stats.recipients, bonus.stats.paidCredits).maxSpend,
    }))
    .filter(({ before, after }) => after > before)
    .reduce<number | null>((sum, { after }) => (sum ?? 0) + after, null);
  useEffect(() => onRaisedMaxSpendChange?.(raisedMaxSpend), [raisedMaxSpend, onRaisedMaxSpendChange]);

  const toggle = (id: string) =>
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const clearErrors = (id: string) => {
    setFieldErrors(({ [id]: _dropped, ...rest }) => rest);
    setBonusErrors(({ [id]: _dropped, ...rest }) => rest);
  };

  /** Shows a refused write on the field it names, or on the bonus when it names none. */
  const recordError = (id: string, error: unknown) => {
    const { message, field, code } = serverErrorOf(error);
    const formField = formFieldOf(field);
    if (formField) {
      setFieldErrors(current => ({ ...current, [id]: { ...current[id], [formField]: message } }));
      return;
    }
    setBonusErrors(current => ({
      ...current,
      [id]:
        code === GEAR_PROMOTION_FIELD_LOCKED
          ? 'The bonus started running while you edited it, so some of these fields are now locked. Reload to see its current settings.'
          : message,
    }));
  };

  const addBonus = () => {
    const tempId = `new-${nextTempId}`;
    setNextTempId(id => id + 1);
    setDrafts(current => [...current, { tempId, form: newBonusForm(actions[0] ?? '') }]);
    setExpanded(current => new Set(current).add(tempId));
  };

  const saveCeiling = async (): Promise<boolean> => {
    if (!ceilingDirty || ceiling === null) return true;
    const trimmed = ceiling.trim();
    if (trimmed && !/^\d+$/.test(trimmed)) {
      setCeilingError('Enter a whole number of credits, or leave it empty for no limit.');
      return false;
    }
    try {
      await setCeiling.mutateAsync(trimmed ? Number(trimmed) : null);
      setCeilingInput(null);
      setCeilingError(null);
      return true;
    } catch (error) {
      setCeilingError(getErrorMessage(error));
      return false;
    }
  };

  const saveBonuses = async (): Promise<boolean> => {
    if (!campaignId) return drafts.length === 0;
    let ok = true;
    for (const bonus of bonuses) {
      if (!isDirtyBonus(bonus)) continue;
      const form = edits[bonus.id];
      const invalid = validateForm(form, bonus.status, bonus.stats.claims);
      clearErrors(bonus.id);
      if (Object.keys(invalid).length > 0) {
        setFieldErrors(current => ({ ...current, [bonus.id]: invalid }));
        ok = false;
        continue;
      }
      try {
        const patch = patchBody(editBases[bonus.id] ?? formFromBonus(bonus), form, bonus.status);
        if (Object.keys(patch).length > 0) await updateBonus.mutateAsync({ id: bonus.id, patch });
        dropEdit(bonus.id);
      } catch (error) {
        recordError(bonus.id, error);
        ok = false;
      }
    }
    for (const draft of drafts) {
      const invalid = validateForm(draft.form, 'draft');
      clearErrors(draft.tempId);
      if (Object.keys(invalid).length > 0) {
        setFieldErrors(current => ({ ...current, [draft.tempId]: invalid }));
        ok = false;
        continue;
      }
      try {
        const created = await createBonus.mutateAsync(createBody(draft.form, campaignId));
        setDrafts(current => current.filter(candidate => candidate.tempId !== draft.tempId));
        setExpanded(current => new Set(current).add(created.id));
      } catch (error) {
        recordError(draft.tempId, error);
        ok = false;
      }
    }
    return ok;
  };

  useImperativeHandle(ref, () => ({
    save: async () => {
      // A raised or cleared ceiling goes first so a bigger bonus fits under it; a lowered one goes
      // last, after any bonus it would have refused has been lowered.
      const next = ceiling?.trim() ? Number(ceiling.trim()) : null;
      const current = data?.summary.perPersonMaxCredits ?? null;
      const raisesCeiling = ceilingDirty && (next === null || (current !== null && next > current));
      if (raisesCeiling) {
        const ceilingOk = await saveCeiling();
        const bonusesOk = await saveBonuses();
        return ceilingOk && bonusesOk;
      }
      const bonusesOk = await saveBonuses();
      const ceilingOk = await saveCeiling();
      return bonusesOk && ceilingOk;
    },
  }));

  const runTransition = async (bonus: CampaignBonus, kind: 'pause' | 'resume') => {
    clearErrors(bonus.id);
    try {
      await transition.mutateAsync({ id: bonus.id, transition: kind });
      const reverse = kind === 'pause' ? 'resume' : 'pause';
      showUndoToast({
        message: kind === 'pause' ? 'Bonus paused.' : 'Bonus resumed.',
        onUndo: async () => {
          await transition.mutateAsync({ id: bonus.id, transition: reverse });
        },
      });
    } catch (error) {
      recordError(bonus.id, error);
    }
  };

  const remove = async (bonus: CampaignBonus) => {
    clearErrors(bonus.id);
    try {
      await removeBonus.mutateAsync(bonus.id);
      dropEdit(bonus.id);
      showUndoToast({
        message: 'Bonus removed.',
        // Re-creates the draft as it was saved, key included, so a template's {{gearLink:<key>}} still resolves.
        onUndo: async () => {
          await createBonus.mutateAsync({
            ...createBody(formFromBonus(bonus), bonus.campaignRef.id),
            key: bonus.key,
            startsAt: bonus.startsAt,
            title: bonus.title,
          });
        },
      });
    } catch (error) {
      recordError(bonus.id, error);
    }
  };

  const removeDraft = (draft: NewDraft) => {
    const index = drafts.findIndex(candidate => candidate.tempId === draft.tempId);
    setDrafts(current => current.filter(candidate => candidate.tempId !== draft.tempId));
    clearErrors(draft.tempId);
    showUndoToast({
      message: 'Bonus removed.',
      onUndo: () => setDrafts(current => [...current.slice(0, index), draft, ...current.slice(index)]),
    });
  };

  const confirmTransition = async () => {
    if (!confirm) return;
    setConfirmError(null);
    const { bonus, kind, recount } = confirm;
    try {
      await transition.mutateAsync({
        id: bonus.id,
        transition: kind,
        confirmMaxSpend: kind === 'activate' ? (recount?.maxSpend ?? bonus.stats.maxSpend) : undefined,
      });
      setConfirm(null);
      showUndoToast({ message: kind === 'activate' ? 'Bonus activated.' : 'Bonus ended.' });
    } catch (error) {
      const { message, field, body } = serverErrorOf(error);
      // Activation re-counts the audience; when it moved, the dialog asks for the new figure.
      if (field === 'confirmMaxSpend' && typeof body.maxSpend === 'number' && typeof body.recipients === 'number') {
        const recipientsStaff = typeof body.recipientsStaff === 'number' ? body.recipientsStaff : 0;
        setConfirm({
          ...confirm,
          recount: { maxSpend: body.maxSpend, recipients: body.recipients, recipientsStaff },
        });
        setConfirmError(`The audience changed since this bonus was saved. ${message}`);
        return;
      }
      setConfirmError(message);
    }
  };

  // Totals follow the forms, so an unsaved edit or new bonus shows in them before Save.
  const rows = [
    ...bonuses.map(bonus => {
      const form = formOf(bonus);
      const live = maxSpendOf(form, bonus.stats.recipients, bonus.stats.paidCredits).maxSpend;
      return { name: actionCopy(form.action).name, maxSpend: isDirtyBonus(bonus) ? live : bonus.stats.maxSpend };
    }),
    ...drafts.map(draft => ({
      name: actionCopy(draft.form.action).name,
      maxSpend: maxSpendOf(draft.form, campaignRecipients).maxSpend,
    })),
  ].filter(row => row.maxSpend > 0);
  const total = rows.reduce((sum, row) => sum + row.maxSpend, 0);
  const count = bonuses.length + drafts.length;
  const active = bonuses.filter(bonus => effectiveStatus(bonus) === 'active').length;
  const paused = bonuses.filter(bonus => effectiveStatus(bonus) === 'paused').length;
  const draftCount = bonuses.filter(bonus => bonus.status === 'draft').length + drafts.length;

  const renderBody = () => {
    if (!campaignId) {
      return (
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid="email-job-reward-unsaved-campaign">
          Save the campaign to add a bonus.
        </Typography>
      );
    }
    if (query.isLoading) return <LoadingState label="Loading bonuses" testId="email-job-reward-loading" />;
    if (query.isError || !data) {
      return (
        <ErrorState
          message={`Bonuses could not be loaded. ${getErrorMessage(query.error)}`}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      );
    }

    const addButton = canManage && (
      <Box>
        <Button
          variant="outlined"
          color="neutral"
          onClick={addBonus}
          disabled={actions.length === 0}
          data-testid="email-job-reward-add-bonus"
        >
          + Add bonus
        </Button>
      </Box>
    );

    if (count === 0) {
      return (
        <Stack gap={1.5} data-testid="email-job-reward-empty">
          <Typography level="body-sm" sx={{ color: 'admin.inkSecondary' }}>
            No bonuses on this campaign. Add one to pay recipients who finish an action after reading it.
          </Typography>
          {addButton}
        </Stack>
      );
    }

    return (
      <Stack gap={2}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          justifyContent="space-between"
          gap={1}
          data-testid="email-job-reward-total"
          sx={{
            p: 2,
            borderRadius: 'sm',
            bgcolor: 'admin.surfaceSubtle',
            border: '1px solid',
            borderColor: 'admin.border',
          }}
        >
          <Stack gap={0.25}>
            <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
              Max spend (worked out, not a cap you set)
            </Typography>
            <Typography
              level="h3"
              data-testid="email-job-reward-total-value"
              sx={{ fontVariantNumeric: 'tabular-nums', color: 'admin.ink' }}
            >
              {formatCredits(total)}
            </Typography>
          </Stack>
          <Stack gap={0.25} sx={{ textAlign: { sm: 'right' } }}>
            <Typography level="body-sm" sx={{ color: 'admin.inkSecondary' }}>
              {`${count} ${count === 1 ? 'bonus' : 'bonuses'} \u00b7 ${campaignRecipients > 0 ? `${formatNumber(campaignRecipients)} recipients` : 'no recipients yet'}`}
            </Typography>
            {rows.length > 0 && (
              <Typography
                level="body-sm"
                data-testid="email-job-reward-total-breakdown"
                sx={{ color: 'admin.inkSecondary', fontVariantNumeric: 'tabular-nums' }}
              >
                {rows.map(row => `${row.name} ${formatNumber(row.maxSpend)}`).join(' + ')}
              </Typography>
            )}
          </Stack>
        </Stack>

        <FormControl error={Boolean(ceilingError)}>
          <FormLabel>
            Most one person can earn from this campaign
            <Typography component="span" level="body-xs" sx={{ color: 'admin.inkMuted', fontWeight: 'normal', ml: 1 }}>
              optional
            </Typography>
          </FormLabel>
          <Input
            type="number"
            value={ceiling ?? savedCeiling}
            disabled={!canManage}
            onChange={event => {
              setCeilingInput(event.target.value);
              setCeilingError(null);
            }}
            endDecorator="credits"
            slotProps={{
              input: {
                min: 1,
                step: 1,
                'aria-label': 'Most one person can earn from this campaign',
                'data-testid': 'email-job-reward-ceiling-input',
              },
            }}
          />
          <FormHelperText>
            {ceilingError ?? 'Leave empty for no limit. A claim that would go past it is refused, not paid in part.'}
          </FormHelperText>
        </FormControl>

        <Divider />

        {bonuses.map(bonus => (
          <BonusCard
            key={bonus.id}
            bonus={bonus}
            form={formOf(bonus)}
            dirty={isDirtyBonus(bonus)}
            expanded={expanded.has(bonus.id)}
            onToggle={() => toggle(bonus.id)}
            onChange={form => {
              setEditBases(current => (current[bonus.id] ? current : { ...current, [bonus.id]: formFromBonus(bonus) }));
              setEdits(current => ({ ...current, [bonus.id]: form }));
            }}
            errors={fieldErrors[bonus.id] ?? {}}
            error={bonusErrors[bonus.id]}
            recipients={campaignRecipients}
            actions={actions}
            maxAmount={maxAmount}
            maxPool={maxPool}
            readOnly={!canManage}
            sendBlockedReason={canSend ? null : SEND_PERMISSION_REASON}
            pending={transition.isPending || removeBonus.isPending}
            origin={window.location.origin}
            onActivate={() => {
              setConfirmError(null);
              setConfirm({ kind: 'activate', bonus });
            }}
            onPause={() => void runTransition(bonus, 'pause')}
            onResume={() => void runTransition(bonus, 'resume')}
            onEnd={() => {
              setConfirmError(null);
              setConfirm({ kind: 'end', bonus });
            }}
            onRemove={() => void remove(bonus)}
          />
        ))}
        {drafts.map(draft => (
          <BonusCard
            key={draft.tempId}
            form={draft.form}
            dirty
            expanded={expanded.has(draft.tempId)}
            onToggle={() => toggle(draft.tempId)}
            onChange={form =>
              setDrafts(current =>
                current.map(candidate => (candidate.tempId === draft.tempId ? { ...candidate, form } : candidate))
              )
            }
            errors={fieldErrors[draft.tempId] ?? {}}
            error={bonusErrors[draft.tempId]}
            recipients={campaignRecipients}
            actions={actions}
            maxAmount={maxAmount}
            maxPool={maxPool}
            readOnly={!canManage}
            sendBlockedReason={canSend ? null : SEND_PERMISSION_REASON}
            pending={false}
            origin={window.location.origin}
            onActivate={() => {}}
            onPause={() => {}}
            onResume={() => {}}
            onEnd={() => {}}
            onRemove={() => removeDraft(draft)}
          />
        ))}
        {addButton}
      </Stack>
    );
  };

  // Freshest figures for the open dialog: the refetch after a refused activation updates them.
  const latest = confirm ? (bonuses.find(bonus => bonus.id === confirm.bonus.id) ?? confirm.bonus) : null;
  const confirmBonus =
    latest && confirm?.recount ? { ...latest, stats: { ...latest.stats, ...confirm.recount } } : latest;

  return (
    <Accordion defaultExpanded ref={sectionRef} data-testid="email-job-reward-section">
      <AccordionSummary indicator={<ExpandMoreIcon />}>
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography level="title-lg">Reward</Typography>
          {active > 0 && (
            <StatusChip tone="good" label={`${active} active`} data-testid="email-job-reward-active-chip" />
          )}
          {paused > 0 && (
            <StatusChip tone="warn" label={`${paused} paused`} data-testid="email-job-reward-paused-chip" />
          )}
          {draftCount > 0 && (
            <StatusChip tone="neutral" label={`${draftCount} draft`} data-testid="email-job-reward-draft-chip" />
          )}
        </Stack>
      </AccordionSummary>
      <AccordionDetails>
        <Box sx={{ pt: 1 }}>{renderBody()}</Box>
        {confirm && confirmBonus && (
          <BonusConfirmDialog
            kind={confirm.kind}
            bonus={confirmBonus}
            campaignName={campaignName}
            campaignTotal={data?.summary.totalMaxCredits ?? 0}
            bonusCount={bonuses.length}
            perPersonMaxCredits={data?.summary.perPersonMaxCredits ?? null}
            error={confirmError}
            pending={transition.isPending}
            onClose={() => setConfirm(null)}
            onConfirm={confirmTransition}
          />
        )}
      </AccordionDetails>
    </Accordion>
  );
}

function PreviewRow({ label, children }: { label: string; children: string }) {
  return (
    <Stack direction="row" gap={2} sx={{ py: 0.5 }}>
      <Typography level="body-sm" sx={{ color: 'admin.inkMuted', width: '8rem', flexShrink: 0 }}>
        {label}
      </Typography>
      <Typography level="body-sm" sx={{ color: 'admin.ink', fontVariantNumeric: 'tabular-nums' }}>
        {children}
      </Typography>
    </Stack>
  );
}

function BonusConfirmDialog({
  kind,
  bonus,
  campaignName,
  campaignTotal,
  bonusCount,
  perPersonMaxCredits,
  error,
  pending,
  onClose,
  onConfirm,
}: {
  kind: 'activate' | 'end';
  bonus: CampaignBonus;
  campaignName: string;
  campaignTotal: number;
  bonusCount: number;
  perPersonMaxCredits: number | null;
  error: string | null;
  pending: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  if (kind === 'end') {
    return (
      <ActionDialog
        open
        onClose={onClose}
        title="End bonus"
        description="No one can claim it after this. Claims already paid stay paid."
        reasonPresets={[]}
        reasonRequired={false}
        confirmLabel="End bonus"
        tone="danger"
        pending={pending}
        onConfirm={onConfirm}
        data-testid="email-job-reward-end-dialog"
      >
        {error && (
          <Alert color="danger" variant="soft" data-testid="email-job-reward-dialog-error">
            {error}
          </Alert>
        )}
      </ActionDialog>
    );
  }

  const { stats, reward, firstN } = bonus;
  const copy = actionCopy(bonus.trigger.action);
  const limited = firstN !== null && firstN < stats.recipients;
  // The server prices a campaign with no recipients as one person, whatever first N says.
  const noRecipients = stats.recipients === 0;
  const who = noRecipients
    ? '- enough for one person, because no recipients are counted yet'
    : limited
      ? `if the first ${formatNumber(firstN)} people claim it`
      : `if all ${formatNumber(stats.recipients)} recipients claim it`;
  const people = noRecipients
    ? `1 person x ${formatNumber(reward.amount)}, no recipients counted yet`
    : limited
      ? `first ${formatNumber(firstN)} people x ${formatNumber(reward.amount)}`
      : `${formatNumber(stats.recipients)} recipients x ${formatNumber(reward.amount)}`;
  const staff = stats.recipientsStaff > 0 ? `, includes ${formatNumber(stats.recipientsStaff)} staff` : '';
  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Activate bonus"
      description={`Recipients of this campaign who ${copy.describe(bonus.trigger.params)} by ${formatCampaignDeadline(bonus.endsAt, bonus.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE)} can claim ${formatNumber(reward.amount)} credits each. At most ${formatNumber(stats.maxSpend)} credits ${who}.`}
      reasonPresets={[]}
      reasonRequired={false}
      typedAutoFocus
      confirmLabel="Activate bonus"
      typedConfirm={{ expected: String(stats.maxSpend), noun: 'max spend', lead: 'Credits paid cannot be taken back.' }}
      pending={pending}
      onConfirm={onConfirm}
      data-testid="email-job-reward-activate-dialog"
    >
      <Stack data-testid="email-job-reward-activate-preview">
        <PreviewRow label="Action">{copy.option}</PreviewRow>
        <PreviewRow label="Who">{`Recipients of "${campaignName}" (${formatNumber(stats.recipients)} people${staff})`}</PreviewRow>
        <PreviewRow label="Bonus">{`${formatNumber(reward.amount)} credits, once per person`}</PreviewRow>
        <PreviewRow label="Window">{`${formatCampaignShort(bonus.startsAt, bonus.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE)} - ${formatCampaignShort(bonus.endsAt, bonus.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE)}`}</PreviewRow>
        <PreviewRow label="Limit">
          {firstN === null ? 'Everyone who qualifies' : `First ${formatNumber(firstN)} people`}
        </PreviewRow>
        <PreviewRow label="Max spend">{`${formatCredits(stats.maxSpend)} (${people})`}</PreviewRow>
        <PreviewRow label="Campaign total">
          {`${formatCredits(campaignTotal)} across ${bonusCount} ${bonusCount === 1 ? 'bonus' : 'bonuses'}`}
        </PreviewRow>
        {perPersonMaxCredits !== null && (
          <PreviewRow label="Per person">{`At most ${formatCredits(perPersonMaxCredits)} from this campaign`}</PreviewRow>
        )}
      </Stack>
      <Alert color="warning" variant="soft">
        Payouts also draw from the shared daily reward budget. When it runs out, claims queue and pay out later.
      </Alert>
      {error && (
        <Alert color="danger" variant="soft" data-testid="email-job-reward-dialog-error">
          {error}
        </Alert>
      )}
    </ActionDialog>
  );
}
