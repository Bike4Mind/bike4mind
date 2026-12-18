import { useState } from 'react';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  DialogContent,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Stack,
  Switch,
} from '@mui/joy';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  MAX_INVITER_PENDING_CAP,
  grantPackageInviterCapConflict,
  isGrantPackageExpired,
  requiresGrantReason,
  sanitizeLandingPath,
  updateRequiresGrantReason,
  type GrantPackageReasonPolicy,
  type IGrantPackageDocument,
} from '@bike4mind/common';
import { KNOWN_ENTITLEMENT_KEYS } from '@bike4mind/server-utils/lib/entitlements/registry';
import {
  ADMIN_REASON_HINT,
  ADMIN_REASON_PRESETS,
  AdminDialog,
  AdminDialogFooter,
  EMPTY_ADMIN_REASON,
  ReasonPicker,
  composeAdminReason,
  isAdminReasonComplete,
  type AdminReasonDraft,
} from '@client/app/components/admin/shared';
import type { AdminDialogCloseReason } from '@client/app/components/admin/shared/AdminDialog';
import { useFullAdminOnlyReason } from '@client/app/components/admin/shared/MissingPermission';
import { createGrantPackage, updateGrantPackage } from '@client/app/utils/grantPackageAPICalls';
import { createRegInvites } from '@client/app/utils/regInviteAPICalls';
import { createPartnerSignupRule } from '@client/app/utils/partnerSignupRuleAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import { OptionalDateInput } from '@client/app/components/common/OptionalDateInput';
import { todayUtc } from '@client/app/utils/dateUtils';
import { GrantPackageCodesSection, dayOf, expiresAtFromDay, type QueuedCode } from './GrantPackageCodesSection';
import { GrantPackageDomainsSection, domainRuleInput, type QueuedDomain } from './GrantPackageDomainsSection';

type Props = {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  onCreated?: () => void;
  /** Null creates a package; otherwise the package being edited. */
  editing: IGrantPackageDocument | null;
  reasonPolicy: GrantPackageReasonPolicy;
};

type Draft = {
  name: string;
  credits: string;
  totalCap: string;
  dailyCap: string;
  active: boolean;
  /** YYYY-MM-DD from the date input; empty means the package never expires. */
  expiresOn: string;
  /** Where invitees land after first sign-in; empty keeps the default. */
  landingPath: string;
  entitlements: string[];
  tags: string[];
  /** Empty keeps the default storage. */
  storageMb: string;
  /** Empty means the package cannot be assigned to inviters. */
  inviterDefaultPendingCap: string;
};

// Spread to a mutable array for Joy Autocomplete.
const ENTITLEMENT_OPTIONS = [...KNOWN_ENTITLEMENT_KEYS];

const expiryDay = (pkg: IGrantPackageDocument | null): string => dayOf(pkg?.expiresAt);

const toDraft = (pkg: IGrantPackageDocument | null): Draft => ({
  name: pkg?.name ?? '',
  credits: pkg ? String(pkg.credits) : '',
  totalCap: pkg?.totalCap != null ? String(pkg.totalCap) : '',
  dailyCap: pkg?.dailyCap != null ? String(pkg.dailyCap) : '',
  active: pkg?.active ?? true,
  expiresOn: expiryDay(pkg),
  landingPath: pkg?.landingPath ?? '',
  entitlements: pkg?.entitlements ?? [],
  tags: pkg?.tags ?? [],
  storageMb: pkg?.storageMb != null ? String(pkg.storageMb) : '',
  inviterDefaultPendingCap: pkg?.inviterDefaultPendingCap != null ? String(pkg.inviterDefaultPendingCap) : '',
});

const WHOLE = /^\d+$/;

const trimmedDraft = (draft: Draft): Draft => ({
  ...draft,
  name: draft.name.trim(),
  credits: draft.credits.trim(),
  totalCap: draft.totalCap.trim(),
  dailyCap: draft.dailyCap.trim(),
  expiresOn: draft.expiresOn.trim(),
  landingPath: draft.landingPath.trim(),
  tags: draft.tags.map(tag => tag.trim()),
  storageMb: draft.storageMb.trim(),
  inviterDefaultPendingCap: draft.inviterDefaultPendingCap.trim(),
});

/** Empty means unlimited; anything else must be a whole number of at least 1. */
const parseCap = (value: string): number | null | 'invalid' => {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return WHOLE.test(trimmed) && Number(trimmed) >= 1 ? Number(trimmed) : 'invalid';
};

const parseInviterCap = (value: string): number | null | 'invalid' => {
  const cap = parseCap(value);
  return typeof cap === 'number' && cap > MAX_INVITER_PENDING_CAP ? 'invalid' : cap;
};

type PackageFields = {
  name: string;
  credits: number;
  totalCap: number | null;
  dailyCap: number | null;
  active: boolean;
  landingPath: string | null;
  entitlements: string[];
  tags: string[];
  storageMb: number | null;
  inviterDefaultPendingCap: number | null;
};

/** The fields that differ from the stored package, normalized as the server normalizes them; drives the no-op check. */
const changedFields = (fields: PackageFields, pkg: IGrantPackageDocument): Partial<PackageFields> => {
  const stored: PackageFields = {
    name: pkg.name,
    credits: pkg.credits,
    totalCap: pkg.totalCap ?? null,
    dailyCap: pkg.dailyCap ?? null,
    active: pkg.active,
    landingPath: pkg.landingPath ?? null,
    entitlements: pkg.entitlements ?? [],
    tags: pkg.tags ?? [],
    storageMb: pkg.storageMb ?? null,
    inviterDefaultPendingCap: pkg.inviterDefaultPendingCap ?? null,
  };
  return Object.fromEntries(
    (Object.keys(fields) as (keyof PackageFields)[])
      .filter(key => JSON.stringify(fields[key]) !== JSON.stringify(stored[key]))
      .map(key => [key, fields[key]])
  );
};

export const INVITER_CAP_NEEDS_DAILY_CAP_HINT =
  'A package that inviters can be assigned needs a daily signups cap, which bounds what their invites pay out per day.';

export function GrantPackageFormModal({ open, onClose, onSaved, onCreated, editing, reasonPolicy }: Props) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(editing));
  const [reason, setReason] = useState<AdminReasonDraft>(EMPTY_ADMIN_REASON);
  const [formError, setFormError] = useState<string | null>(null);
  // Set when a create saved the package but a queued code or domain failed; the form then keeps editing that package.
  const [saved, setSaved] = useState<IGrantPackageDocument | null>(null);
  const [queuedCodes, setQueuedCodes] = useState<QueuedCode[]>([]);
  const [queuedDomains, setQueuedDomains] = useState<QueuedDomain[]>([]);
  const current = saved ?? editing;

  const creditsText = draft.credits.trim();
  const credits = WHOLE.test(creditsText) ? Number(creditsText) : null;
  const totalCap = parseCap(draft.totalCap);
  const dailyCap = parseCap(draft.dailyCap);
  const storageMb = parseCap(draft.storageMb);
  const inviterCap = parseInviterCap(draft.inviterDefaultPendingCap);
  const inviterCapNeedsDailyCap =
    typeof inviterCap === 'number' &&
    dailyCap !== 'invalid' &&
    grantPackageInviterCapConflict({ inviterDefaultPendingCap: inviterCap, dailyCap });
  const entitlementsLocked = useFullAdminOnlyReason() !== null;
  // An edit that leaves the day alone keeps the stored instant; only a newly picked day is rounded to its end.
  const expiryChanged = !current || draft.expiresOn !== expiryDay(current);
  const expiresAt =
    !expiryChanged && current?.expiresAt ? new Date(current.expiresAt) : expiresAtFromDay(draft.expiresOn);
  const expiryInvalid =
    expiresAt !== null && (Number.isNaN(expiresAt.getTime()) || (!current && isGrantPackageExpired({ expiresAt })));
  const landingText = draft.landingPath.trim();
  const landingInvalid = landingText !== '' && sanitizeLandingPath(landingText) === null;
  const valid =
    draft.name.trim() !== '' &&
    credits !== null &&
    totalCap !== 'invalid' &&
    dailyCap !== 'invalid' &&
    storageMb !== 'invalid' &&
    inviterCap !== 'invalid' &&
    !inviterCapNeedsDailyCap &&
    !expiryInvalid &&
    !landingInvalid;

  const reasonRequired =
    valid &&
    (current
      ? updateRequiresGrantReason(current, { credits, totalCap, active: draft.active, expiresAt }, reasonPolicy)
      : requiresGrantReason({ credits, totalCap }, reasonPolicy));

  const fields: PackageFields | null = valid
    ? {
        name: draft.name.trim(),
        credits,
        totalCap,
        dailyCap,
        active: draft.active,
        landingPath: landingText === '' ? null : landingText,
        entitlements: draft.entitlements,
        tags: draft.tags.map(tag => tag.trim()),
        storageMb,
        inviterDefaultPendingCap: inviterCap,
      }
    : null;
  const patchFields = fields && current ? changedFields(fields, current) : {};
  const dirty = current
    ? !valid || expiryChanged || Object.keys(patchFields).length > 0
    : JSON.stringify(trimmedDraft(draft)) !== JSON.stringify(trimmedDraft(toDraft(null))) ||
      queuedCodes.length > 0 ||
      queuedDomains.length > 0;
  // A package left half-created keeps Save enabled so the form can still be retried.
  const unchanged = editing !== null && saved === null && !dirty;

  const save = useMutation({
    mutationFn: async () => {
      // Unreachable while the save button is disabled for an invalid draft; kept so `fields` is non-null below.
      /* v8 ignore next */
      if (!fields) throw new Error('Fix the highlighted fields first');
      const body = {
        ...fields,
        ...(expiryChanged ? { expiresAt } : {}),
        ...(reasonRequired ? { reason: composeAdminReason(reason) } : {}),
      };
      if (current) return { pkg: await updateGrantPackage(current.id, body), failure: null };
      const pkg = await createGrantPackage(body);
      // Codes first, then domains; the first failure stops the run and names everything left unsent.
      const links = [
        ...queuedCodes.map(code => ({
          isCode: true,
          create: () => createRegInvites({ multiple: 1, unlimitedUse: code.unlimitedUse, grantPackageId: pkg.id }),
        })),
        ...queuedDomains.map(domain => ({
          isCode: false,
          create: () => createPartnerSignupRule(domainRuleInput(domain, pkg.id)),
        })),
      ];
      for (const [index, link] of links.entries()) {
        try {
          await link.create();
        } catch (error) {
          const missingCodes = links.slice(index).filter(rest => rest.isCode).length;
          const missingDomains = links.length - index - missingCodes;
          const missing = [
            missingCodes > 0 ? `${missingCodes} of ${queuedCodes.length} codes` : null,
            missingDomains > 0 ? `${missingDomains} of ${queuedDomains.length} partner domains` : null,
          ]
            .filter(Boolean)
            .join(' and ');
          return {
            pkg,
            failure: `Created ${pkg.name}, but ${missing} were not created: ${getErrorMessage(error)}. Add them below.`,
          };
        }
      }
      return { pkg, failure: null };
    },
    onSuccess: ({ pkg, failure }) => {
      onSaved();
      if (!current) onCreated?.();
      if (failure) {
        setSaved(pkg);
        setQueuedCodes([]);
        setQueuedDomains([]);
        setFormError(failure);
        return;
      }
      toast.success(current ? `Updated ${pkg.name}` : `Created ${pkg.name}`);
      onClose();
    },
    onError: (error: unknown) => setFormError(getErrorMessage(error)),
  });

  const blocked = inviterCapNeedsDailyCap
    ? INVITER_CAP_NEEDS_DAILY_CAP_HINT
    : !valid
      ? 'Fill in a name, credits, valid caps and storage, a future expiry date and a landing path that starts with a single /.'
      : reasonRequired && !isAdminReasonComplete(reason)
        ? ADMIN_REASON_HINT
        : null;
  const set = (patch: Partial<Draft>) => setDraft(current => ({ ...current, ...patch }));

  // A save in flight ignores every close; a dirty form ignores only a stray backdrop click or Esc.
  const handleClose = (closeReason?: AdminDialogCloseReason) => {
    if (save.isPending) return;
    if (dirty && (closeReason === 'backdropClick' || closeReason === 'escapeKeyDown')) return;
    onClose();
  };

  return (
    <AdminDialog
      open={open}
      onClose={handleClose}
      closeDisabled={save.isPending}
      title={current ? 'Edit grant package' : 'Create grant package'}
      width={760}
      data-testid="grant-package-form"
      footer={
        <Stack gap={1} sx={{ pt: 1 }}>
          {formError && (
            <Alert color="danger" data-testid="grant-package-form-error">
              {formError}
            </Alert>
          )}
          {blocked && <FormHelperText data-testid="grant-package-blocked-hint">{blocked}</FormHelperText>}
          {!blocked && unchanged && (
            <FormHelperText data-testid="grant-package-no-changes-hint">No changes to save</FormHelperText>
          )}
          <AdminDialogFooter>
            <Button
              variant="plain"
              color="neutral"
              onClick={() => onClose()}
              disabled={save.isPending}
              data-testid="grant-package-cancel-btn"
            >
              Cancel
            </Button>
            <Button
              onClick={() => save.mutate()}
              loading={save.isPending}
              disabled={blocked !== null || unchanged}
              data-testid="grant-package-save-btn"
            >
              {current ? 'Save package' : 'Create package'}
            </Button>
          </AdminDialogFooter>
        </Stack>
      }
    >
      <DialogContent>
        <Stack gap={1.5}>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 1.5,
              '@media (max-width: 599px)': { gridTemplateColumns: '1fr' },
              '& > .grant-package-full': { gridColumn: '1 / -1' },
            }}
            data-testid="grant-package-fields-grid"
          >
            <FormControl required data-testid="grant-package-name-field">
              <FormLabel>Name</FormLabel>
              <Input
                value={draft.name}
                onChange={e => set({ name: e.target.value })}
                slotProps={{ input: { 'data-testid': 'grant-package-name-input' } }}
              />
            </FormControl>
            <FormControl
              required
              error={creditsText !== '' && credits === null}
              data-testid="grant-package-credits-field"
            >
              <FormLabel>Credits per signup</FormLabel>
              <Input
                value={draft.credits}
                inputMode="numeric"
                onChange={e => set({ credits: e.target.value })}
                slotProps={{ input: { 'data-testid': 'grant-package-credits-input' } }}
              />
            </FormControl>
            <FormControl className="grant-package-full" data-testid="grant-package-entitlements-field">
              <FormLabel>Entitlements</FormLabel>
              <Autocomplete
                multiple
                freeSolo
                autoSelect
                options={ENTITLEMENT_OPTIONS}
                value={draft.entitlements}
                disabled={entitlementsLocked}
                onChange={(_event, entitlements) => set({ entitlements })}
                placeholder={draft.entitlements.length ? '' : 'Select entitlements to grant'}
                slotProps={{ input: { 'data-testid': 'grant-package-entitlements-input' } }}
              />
              <FormHelperText>
                {entitlementsLocked
                  ? 'What the invitee can access. Only full administrators can change entitlements.'
                  : 'What the invitee can access. Pick a known product, or type a lake grant as datalake:<slug>.'}
              </FormHelperText>
            </FormControl>
            <FormControl className="grant-package-full" data-testid="grant-package-tags-field">
              <FormLabel>Tags</FormLabel>
              <Autocomplete
                multiple
                freeSolo
                autoSelect
                options={[]}
                value={draft.tags}
                onChange={(_event, tags) => set({ tags })}
                placeholder={draft.tags.length ? '' : 'Type a tag and press Enter'}
                slotProps={{ input: { 'data-testid': 'grant-package-tags-input' } }}
              />
              <FormHelperText>Labels added to the invitee&apos;s account, for grouping and reporting.</FormHelperText>
            </FormControl>
            <FormControl error={storageMb === 'invalid'} data-testid="grant-package-storage-mb-field">
              <FormLabel>Storage (MB)</FormLabel>
              <Input
                value={draft.storageMb}
                inputMode="numeric"
                placeholder="Default"
                onChange={e => set({ storageMb: e.target.value })}
                slotProps={{ input: { 'data-testid': 'grant-package-storage-mb-input' } }}
              />
              <FormHelperText>Storage limit for each invitee. Leave empty to keep the default.</FormHelperText>
            </FormControl>
            <FormControl
              error={inviterCap === 'invalid' || inviterCapNeedsDailyCap}
              data-testid="grant-package-inviter-default-pending-cap-field"
            >
              <FormLabel>Inviter default pending cap</FormLabel>
              <Input
                value={draft.inviterDefaultPendingCap}
                inputMode="numeric"
                placeholder="Not assignable"
                onChange={e => set({ inviterDefaultPendingCap: e.target.value })}
                slotProps={{ input: { 'data-testid': 'grant-package-inviter-default-pending-cap-input' } }}
              />
              <FormHelperText data-testid="grant-package-inviter-cap-hint">
                {inviterCapNeedsDailyCap
                  ? INVITER_CAP_NEEDS_DAILY_CAP_HINT
                  : `How many open invites a new inviter assignment may hold, up to ${MAX_INVITER_PENDING_CAP}. Leave empty and the package cannot be assigned to inviters.`}
              </FormHelperText>
            </FormControl>
            <FormControl error={totalCap === 'invalid'} data-testid="grant-package-total-cap-field">
              <FormLabel>Total signups cap</FormLabel>
              <Input
                value={draft.totalCap}
                inputMode="numeric"
                placeholder="Unlimited"
                onChange={e => set({ totalCap: e.target.value })}
                slotProps={{ input: { 'data-testid': 'grant-package-total-cap-input' } }}
              />
            </FormControl>
            <FormControl
              error={dailyCap === 'invalid' || inviterCapNeedsDailyCap}
              data-testid="grant-package-daily-cap-field"
            >
              <FormLabel>Daily signups cap</FormLabel>
              <Input
                value={draft.dailyCap}
                inputMode="numeric"
                placeholder="Unlimited"
                onChange={e => set({ dailyCap: e.target.value })}
                slotProps={{ input: { 'data-testid': 'grant-package-daily-cap-input' } }}
              />
            </FormControl>
            <FormHelperText className="grant-package-full">
              Leave a cap empty for no limit. Daily caps reset at midnight UTC.
            </FormHelperText>
            <FormControl error={expiryInvalid} data-testid="grant-package-expires-at-field">
              <FormLabel>Expires on</FormLabel>
              <OptionalDateInput
                value={draft.expiresOn}
                onChange={expiresOn => set({ expiresOn })}
                emptyLabel="No expiry"
                setLabel="Set an expiry date"
                clearLabel="Remove expiry date"
                initialDate={todayUtc}
                aria-label="Expires on"
                testId="grant-package-expires-input"
              />
              <FormHelperText>
                Redeemable through the end of this day (UTC). Without a date the package never expires.
              </FormHelperText>
            </FormControl>
            <FormControl error={landingInvalid} data-testid="grant-package-landing-path-field">
              <FormLabel>Landing path</FormLabel>
              <Input
                value={draft.landingPath}
                placeholder="/new"
                onChange={e => set({ landingPath: e.target.value })}
                slotProps={{ input: { 'data-testid': 'grant-package-landing-path-input' } }}
              />
              <FormHelperText>
                Where invitees land after their first sign-in, for example /some/route. Leave empty to keep the default.
              </FormHelperText>
            </FormControl>
            {current && (
              <FormControl
                className="grant-package-full"
                orientation="horizontal"
                sx={{ gap: 1 }}
                data-testid="grant-package-active-field"
              >
                <Switch
                  checked={draft.active}
                  onChange={e => set({ active: e.target.checked })}
                  slotProps={{ input: { 'data-testid': 'grant-package-active-switch' } }}
                />
                <FormLabel>Active</FormLabel>
              </FormControl>
            )}
          </Box>
          {reasonRequired && (
            <>
              <Alert color="warning" data-testid="grant-package-large-grant-alert">
                This package can hand out more credits than the large-grant threshold, so it needs a reason.
              </Alert>
              <ReasonPicker
                presets={ADMIN_REASON_PRESETS.grantPackage}
                value={reason}
                onChange={setReason}
                data-testid="grant-package-reason"
              />
            </>
          )}
          <GrantPackageCodesSection pkg={current} queued={queuedCodes} onQueuedChange={setQueuedCodes} />
          <GrantPackageDomainsSection pkg={current} queued={queuedDomains} onQueuedChange={setQueuedDomains} />
        </Stack>
      </DialogContent>
    </AdminDialog>
  );
}
