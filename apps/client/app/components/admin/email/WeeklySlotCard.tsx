import { useMemo, useState } from 'react';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Checkbox,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Option,
  Select,
  Stack,
  Typography,
} from '@mui/joy';
import EditIcon from '@mui/icons-material/Edit';
import EventRepeatIcon from '@mui/icons-material/EventRepeat';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import {
  isValidTimeZone,
  nextSlotOccurrence,
  rescheduleToSlot,
  WEEKLY_SLOT_WEEKDAYS,
  WeeklySendSlotSchema,
  type WeeklySendSlot,
  type WeeklySlotWeekday,
} from '@bike4mind/common';
import { getErrorMessage } from '@client/app/utils/error';
import {
  useEmailWeeklySlot,
  useUpdateEmailWeeklySlot,
  type WeeklySlotCampaign,
  type WeeklySlotUpdateResult,
} from '@client/app/hooks/data/emailMarketing';
import { AdminDialog, AdminDialogFooter } from '../shared/AdminDialog';
import { ErrorState } from '../shared/ErrorState';
import { LoadingState } from '../shared/LoadingState';
import { AdminPermissionAction } from '../shared/MissingPermission';
import { SettingsSection } from '../shared/SettingsSection';
import { useUndoToast } from '../shared/UndoToast';
import {
  browserTimeZone,
  describeSlot,
  formatInZone,
  formatLocalClock,
  listTimeZones,
  timeZoneOptionLabel,
  toDatetimeLocalValue,
  browserZoneName,
  WEEKDAY_LABELS,
} from './weeklySlotFormat';

const DEFAULT_SLOT_TIME = '09:00';
const DEFAULT_SLOT_WEEKDAY: WeeklySlotWeekday = 'tuesday';
const MAX_LISTED_CUSTOM = 3;

/** The Email Marketing weekly send slot: shown above the campaign list, edited in WeeklySlotDialog. */
export function WeeklySlotCard() {
  const { data, isLoading, isError, refetch, isRefetching } = useEmailWeeklySlot();
  const [dialogOpen, setDialogOpen] = useState(false);
  const slot = data?.slot ?? null;

  return (
    <SettingsSection sx={{ p: 0, mb: 0 }} data-testid="email-weekly-slot-card">
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        flexWrap="wrap"
        gap={1.5}
        sx={{ minHeight: '3.125rem', px: 2, py: 1.5, borderBottom: '1px solid', borderColor: 'admin.border' }}
      >
        <Typography level="title-md" component="h2" startDecorator={<EventRepeatIcon aria-hidden />}>
          Weekly send slot
        </Typography>
        {data && (
          <AdminPermissionAction requirement="settings:manage">
            {disabled => (
              <Button
                size="sm"
                variant={slot ? 'outlined' : 'soft'}
                color={slot ? 'neutral' : 'primary'}
                startDecorator={slot ? <EditIcon /> : <EventRepeatIcon />}
                disabled={disabled}
                onClick={() => setDialogOpen(true)}
                data-testid="email-weekly-slot-edit-btn"
              >
                {slot ? 'Change slot' : 'Set weekly slot'}
              </Button>
            )}
          </AdminPermissionAction>
        )}
      </Stack>
      <Box sx={{ p: 2 }}>
        {isLoading ? (
          <LoadingState label="Loading the weekly send slot" testId="email-weekly-slot-loading" />
        ) : isError || !data ? (
          <ErrorState
            message="Could not load the weekly send slot."
            onRetry={() => void refetch()}
            retrying={isRefetching}
          />
        ) : slot && data.nextOccurrence ? (
          <Stack gap={0.5}>
            <Typography level="body-md" data-testid="email-weekly-slot-summary">
              {describeSlot(slot)}
            </Typography>
            <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
              Next slot: {formatInZone(new Date(data.nextOccurrence), slot.timeZone)}. New campaigns are prefilled with
              it when you schedule them. Nothing sends until someone schedules it.
            </Typography>
          </Stack>
        ) : (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }} data-testid="email-weekly-slot-empty">
            No weekly slot. When you schedule a campaign, the time starts one hour from now.
          </Typography>
        )}
      </Box>
      {dialogOpen && data && (
        <WeeklySlotDialog
          slot={slot}
          scheduledCampaigns={data.scheduledCampaigns}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </SettingsSection>
  );
}

function savedMessage(result: WeeklySlotUpdateResult): string {
  const moved = result.moved.length;
  const skipped = result.skipped.length;
  if (moved + skipped === 0) return 'Weekly send slot saved.';
  if (skipped === 0) return `Weekly send slot saved. Moved ${moved} campaign${moved === 1 ? '' : 's'}.`;
  return `Weekly send slot saved. Moved ${moved} of ${moved + skipped} campaigns; ${skipped} had already started sending or changed.`;
}

type WeeklySlotDialogProps = {
  slot: WeeklySendSlot | null;
  scheduledCampaigns: WeeklySlotCampaign[];
  onClose: () => void;
};

export function WeeklySlotDialog({ slot, scheduledCampaigns, onClose }: WeeklySlotDialogProps) {
  const updateMutation = useUpdateEmailWeeklySlot();
  const showToast = useUndoToast();
  const [weekday, setWeekday] = useState<WeeklySlotWeekday>(slot?.weekday ?? DEFAULT_SLOT_WEEKDAY);
  const [time, setTime] = useState(slot?.time ?? DEFAULT_SLOT_TIME);
  const [timeZone, setTimeZone] = useState(slot?.timeZone ?? browserTimeZone());
  const [moveChecked, setMoveChecked] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const timeZones = useMemo(() => listTimeZones(), []);
  const zoneLabels = useMemo(() => new Map(timeZones.map(zone => [zone, timeZoneOptionLabel(zone)])), [timeZones]);

  const parsedDraft = WeeklySendSlotSchema.safeParse({ weekday, time, timeZone });
  const draft = parsedDraft.success ? parsedDraft.data : null;
  const unchanged = slot !== null && slot.weekday === weekday && slot.time === time && slot.timeZone === timeZone;
  const now = new Date();
  const nextOccurrence = draft ? nextSlotOccurrence(draft, now) : null;

  // Only campaigns on the old slot are offered; one placed at a custom time stays where it is.
  const onSlot = slot ? scheduledCampaigns.filter(campaign => campaign.onSlot) : [];
  const custom = slot ? scheduledCampaigns.filter(campaign => !campaign.onSlot) : [];
  const offerMove = onSlot.length > 0 && !unchanged;
  const moving = offerMove && moveChecked;
  const saving = updateMutation.isPending;

  const handleSave = () => {
    if (!draft || unchanged || saving) return;
    setError(null);
    updateMutation.mutate(
      { slot: draft, moveCampaignIds: moving ? onSlot.map(campaign => campaign.id) : [] },
      {
        onSuccess: result => {
          showToast({ message: savedMessage(result) });
          onClose();
        },
        onError: err => setError(getErrorMessage(err)),
      }
    );
  };

  const handleRemove = () => {
    if (!slot || saving) return;
    setError(null);
    const previous = slot;
    updateMutation.mutate(
      { slot: null },
      {
        onSuccess: () => {
          showToast({
            message: 'Weekly send slot removed.',
            onUndo: () => updateMutation.mutateAsync({ slot: previous }).then(() => undefined),
          });
          onClose();
        },
        onError: err => setError(getErrorMessage(err)),
      }
    );
  };

  const primaryLabel = moving
    ? `Save and move ${onSlot.length} campaign${onSlot.length === 1 ? '' : 's'}`
    : 'Save slot';
  const browserZone = browserTimeZone();

  return (
    <AdminDialog
      title={slot ? 'Change weekly send slot' : 'Set weekly send slot'}
      onClose={() => !saving && onClose()}
      closeDisabled={saving}
      width={640}
      anchorTop
      data-testid="email-weekly-slot-dialog"
      footer={
        <AdminDialogFooter>
          {slot && (
            <Button
              variant="plain"
              color="danger"
              onClick={handleRemove}
              disabled={saving}
              sx={{ mr: 'auto' }}
              data-testid="email-weekly-slot-remove-btn"
            >
              Remove slot
            </Button>
          )}
          <Button variant="plain" color="neutral" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            loading={saving}
            disabled={!draft || unchanged}
            data-testid="email-weekly-slot-save-btn"
          >
            {primaryLabel}
          </Button>
        </AdminDialogFooter>
      }
    >
      <Stack gap={2}>
        <Box
          sx={{
            display: 'grid',
            gap: 1.5,
            gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr 1.8fr' },
          }}
        >
          <FormControl>
            <FormLabel>Day</FormLabel>
            <Select
              autoFocus
              value={weekday}
              onChange={(_, value) => value && setWeekday(value)}
              disabled={saving}
              data-testid="email-weekly-slot-weekday"
            >
              {WEEKLY_SLOT_WEEKDAYS.map(day => (
                <Option key={day} value={day}>
                  {WEEKDAY_LABELS[day]}
                </Option>
              ))}
            </Select>
          </FormControl>
          <FormControl>
            <FormLabel>Time</FormLabel>
            <Input
              type="time"
              value={time}
              onChange={event => setTime(event.target.value)}
              disabled={saving}
              slotProps={{ input: { 'data-testid': 'email-weekly-slot-time' } }}
            />
          </FormControl>
          <FormControl>
            <FormLabel>Time zone</FormLabel>
            <Autocomplete
              options={timeZones}
              value={timeZone}
              onChange={(_, value) => value && isValidTimeZone(value) && setTimeZone(value)}
              getOptionLabel={zone => zoneLabels.get(zone) ?? zone}
              disableClearable
              disabled={saving}
              slotProps={{ input: { 'data-testid': 'email-weekly-slot-timezone' } }}
            />
          </FormControl>
        </Box>

        {draft && nextOccurrence && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted', mt: -1 }} data-testid="email-weekly-slot-next">
            Next slot: {formatInZone(nextOccurrence, draft.timeZone)}
            {draft.timeZone !== browserZone && ` (${formatLocalClock(nextOccurrence)} your time)`}.
          </Typography>
        )}

        {offerMove && (
          <Stack gap={1}>
            <Checkbox
              checked={moveChecked}
              onChange={event => setMoveChecked(event.target.checked)}
              disabled={saving}
              label={`Move ${onSlot.length} scheduled campaign${onSlot.length === 1 ? '' : 's'} to the new slot`}
              slotProps={{ label: { sx: { fontWeight: 600 } }, input: { 'data-testid': 'email-weekly-slot-move' } }}
            />
            <Typography level="body-xs" sx={{ color: 'admin.inkMuted', pl: 3.5, mt: -0.75 }}>
              Each keeps its week. Campaigns already sending are not changed.
            </Typography>
            {moveChecked && draft && (
              <Box
                component="ul"
                aria-label="Campaigns to move"
                data-testid="email-weekly-slot-move-list"
                sx={{
                  listStyle: 'none',
                  m: 0,
                  p: 0,
                  border: '1px solid',
                  borderColor: 'admin.border',
                  borderRadius: 'md',
                }}
              >
                {onSlot.map(campaign => (
                  <MoveRow key={campaign.id} campaign={campaign} oldSlot={slot!} newSlot={draft} now={now} />
                ))}
              </Box>
            )}
          </Stack>
        )}

        {custom.length > 0 && !unchanged && (
          <Alert color="warning" variant="soft" size="sm" data-testid="email-weekly-slot-custom-note">
            {customNote(custom, slot!.timeZone)}
          </Alert>
        )}

        {error && (
          <Alert color="danger" variant="soft" data-testid="email-weekly-slot-error">
            {error}
          </Alert>
        )}
      </Stack>
    </AdminDialog>
  );
}

function customNote(custom: WeeklySlotCampaign[], timeZone: string): string {
  const listed = custom
    .slice(0, MAX_LISTED_CUSTOM)
    .map(
      campaign => `${campaign.name} (${formatInZone(new Date(campaign.scheduledAt), timeZone, { withYear: false })})`
    )
    .join(', ');
  const more = custom.length > MAX_LISTED_CUSTOM ? ` and ${custom.length - MAX_LISTED_CUSTOM} more` : '';
  const subject =
    custom.length === 1
      ? '1 campaign has a custom time and stays'
      : `${custom.length} campaigns have custom times and stay`;
  return `${subject} as scheduled: ${listed}${more}.`;
}

function MoveRow({
  campaign,
  oldSlot,
  newSlot,
  now,
}: {
  campaign: WeeklySlotCampaign;
  oldSlot: WeeklySendSlot;
  newSlot: WeeklySendSlot;
  now: Date;
}) {
  const from = formatInZone(new Date(campaign.scheduledAt), oldSlot.timeZone, { withYear: false });
  const to = formatInZone(rescheduleToSlot(newSlot, new Date(campaign.scheduledAt), now), newSlot.timeZone, {
    withYear: false,
  });
  return (
    <Box
      component="li"
      aria-label={`${campaign.name}: from ${from} to ${to}`}
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: '1fr', sm: 'minmax(0, 1fr) auto auto auto' },
        alignItems: 'center',
        gap: { xs: 0.25, sm: 1 },
        px: 1.5,
        py: 1,
        '& + &': { borderTop: '1px solid', borderColor: 'admin.border' },
      }}
    >
      <Typography level="body-sm">{campaign.name}</Typography>
      <Typography
        level="body-sm"
        sx={{ color: 'admin.inkMuted', textDecoration: 'line-through', whiteSpace: { sm: 'nowrap' } }}
      >
        {from}
      </Typography>
      <ArrowForwardRoundedIcon aria-hidden sx={{ fontSize: 18, display: { xs: 'none', sm: 'block' } }} />
      <Typography level="body-sm" sx={{ whiteSpace: { sm: 'nowrap' } }}>
        {to}
      </Typography>
    </Box>
  );
}

/** Under the Schedule sheet's "Send at" input: says whether the value is the weekly slot or a custom time. */
export function WeeklySlotScheduleHint({
  slot,
  value,
  onUseSlot,
}: {
  slot: WeeklySendSlot;
  value: string;
  onUseSlot: () => void;
}) {
  const occurrence = nextSlotOccurrence(slot, new Date());
  if (value !== toDatetimeLocalValue(occurrence)) {
    return (
      <FormHelperText data-testid="email-job-schedule-slot-hint">
        Custom time for this campaign.
        <Button
          size="sm"
          variant="plain"
          startDecorator={<EventRepeatIcon />}
          onClick={onUseSlot}
          sx={{ ml: 0.5, minHeight: 0, py: 0.25, px: 0.75 }}
          data-testid="email-job-schedule-use-slot-btn"
        >
          Use weekly slot
        </Button>
      </FormHelperText>
    );
  }
  const browserZone = browserTimeZone();
  const zoneNote =
    slot.timeZone === browserZone ? '' : ` Shown in your time zone (${browserZoneName(browserZone, occurrence)}).`;
  return (
    <FormHelperText data-testid="email-job-schedule-slot-hint">
      Weekly slot: {formatInZone(occurrence, slot.timeZone, { withYear: false })}.{zoneNote} Change it to send this
      campaign at a different time.
    </FormHelperText>
  );
}
