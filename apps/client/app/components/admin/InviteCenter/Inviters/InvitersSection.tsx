import { useState } from 'react';
import { Alert, Button, FormControl, FormHelperText, FormLabel, Input, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import { MAX_INVITER_PENDING_CAP } from '@bike4mind/common';
import { DataTable, EmptyState, ActionDialog, ADMIN_REASON_PRESETS, type DataColumn } from '../../shared';
import UserSelector from '../../shared/UserSelector';
import GrantPackageSelect, { useSelectedGrantPackage } from '../shared/GrantPackageSelect';
import {
  useAdminInviterAssignments,
  useAssignInviterPackage,
  useRevokeInviterAssignment,
  useUpdateInviterAssignment,
} from '@client/app/hooks/data/delegatedInvites';
import type { AdminInviterAssignment } from '@client/app/utils/delegatedInviteAPICalls';
import { getErrorMessage } from '@client/app/utils/error';

const userLabel = (row: AdminInviterAssignment) => row.user?.name || row.user?.email || row.userId;

const parseCap = (value: string): number | null => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_INVITER_PENDING_CAP ? parsed : null;
};

const RaiseCapDialog = ({ row, onClose }: { row: AdminInviterAssignment; onClose: () => void }) => {
  const update = useUpdateInviterAssignment();
  const [cap, setCap] = useState(String(row.pendingCap));
  const [error, setError] = useState<string | null>(null);
  const parsed = parseCap(cap);
  const blocked =
    parsed === null
      ? `Enter a whole number from 1 to ${MAX_INVITER_PENDING_CAP}.`
      : parsed === row.pendingCap
        ? 'Enter a different cap.'
        : null;

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Raise cap"
      description={`Most invites ${userLabel(row)} may have pending at once for ${row.packageName ?? 'this package'}.`}
      reasonPresets={ADMIN_REASON_PRESETS.grantPackage}
      confirmLabel="Save cap"
      blockedReason={blocked}
      pending={update.isPending}
      onConfirm={async reason => {
        if (parsed === null) return;
        setError(null);
        try {
          await update.mutateAsync({ id: row.id, pendingCap: parsed, reason });
          toast.success('Cap updated');
          onClose();
        } catch (caught) {
          setError(getErrorMessage(caught));
        }
      }}
      data-testid="inviters-raise-cap-dialog"
    >
      <FormControl>
        <FormLabel>Pending cap</FormLabel>
        <Input
          type="number"
          value={cap}
          onChange={e => setCap(e.target.value)}
          slotProps={{ input: { min: 1, max: MAX_INVITER_PENDING_CAP, 'data-testid': 'inviters-raise-cap-input' } }}
        />
      </FormControl>
      {error && (
        <Alert color="danger" data-testid="inviters-raise-cap-error">
          {error}
        </Alert>
      )}
    </ActionDialog>
  );
};

const RevokeDialog = ({ row, onClose }: { row: AdminInviterAssignment; onClose: () => void }) => {
  const revoke = useRevokeInviterAssignment();
  const [error, setError] = useState<string | null>(null);

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Revoke package"
      description={`${userLabel(row)} can no longer send, cancel or resend invites for ${row.packageName ?? 'this package'}. Invites already sent stay redeemable.`}
      reasonPresets={[]}
      reasonRequired={false}
      confirmLabel="Revoke"
      tone="danger"
      pending={revoke.isPending}
      onConfirm={async () => {
        setError(null);
        try {
          await revoke.mutateAsync(row.id);
          toast.success('Package revoked');
          onClose();
        } catch (caught) {
          setError(getErrorMessage(caught));
        }
      }}
      data-testid="inviters-revoke-dialog"
    >
      {error && (
        <Alert color="danger" data-testid="inviters-revoke-error">
          {error}
        </Alert>
      )}
    </ActionDialog>
  );
};

const AssignForm = () => {
  const assign = useAssignInviterPackage();
  const [userId, setUserId] = useState<string | null>(null);
  const [packageId, setPackageId] = useState<string | null>(null);
  const [cap, setCap] = useState('');
  const selected = useSelectedGrantPackage(packageId);
  const capInvalid = cap.trim() !== '' && parseCap(cap) === null;

  const handleAssign = async () => {
    if (!userId || !packageId || capInvalid) return;
    try {
      await assign.mutateAsync({
        userId,
        grantPackageId: packageId,
        ...(cap.trim() ? { pendingCap: Number(cap) } : {}),
      });
      toast.success('Package assigned');
      setUserId(null);
      setPackageId(null);
      setCap('');
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  };

  return (
    <Stack gap={2} sx={{ maxWidth: 480 }} data-testid="inviters-assign-form">
      <UserSelector label="User" value={userId} onChange={setUserId} required />
      <GrantPackageSelect
        value={packageId}
        onChange={setPackageId}
        testId="inviters-assign-package-select"
        required
        helperText="Only packages with a pending cap and a daily cap can be assigned."
        filter={pkg => pkg.inviterDefaultPendingCap != null && pkg.dailyCap != null}
      />
      <FormControl error={capInvalid}>
        <FormLabel>Pending cap</FormLabel>
        <Input
          type="number"
          placeholder={selected?.inviterDefaultPendingCap != null ? String(selected.inviterDefaultPendingCap) : ''}
          value={cap}
          onChange={e => setCap(e.target.value)}
          slotProps={{ input: { min: 1, max: MAX_INVITER_PENDING_CAP, 'data-testid': 'inviters-assign-cap-input' } }}
        />
        <FormHelperText>
          {capInvalid
            ? `Enter a whole number from 1 to ${MAX_INVITER_PENDING_CAP}.`
            : "Leave empty to use the package's default."}
        </FormHelperText>
      </FormControl>
      <Stack direction="row" justifyContent="flex-end">
        <Button
          onClick={() => void handleAssign()}
          loading={assign.isPending}
          disabled={!userId || !packageId || capInvalid}
          data-testid="inviters-assign-btn"
        >
          Assign package
        </Button>
      </Stack>
    </Stack>
  );
};

const InvitersSection = () => {
  const { data, isPending, error, refetch } = useAdminInviterAssignments();
  const [raising, setRaising] = useState<AdminInviterAssignment | null>(null);
  const [revoking, setRevoking] = useState<AdminInviterAssignment | null>(null);

  const columns: DataColumn<AdminInviterAssignment>[] = [
    {
      id: 'user',
      label: 'User',
      wrap: true,
      render: row => (
        <>
          {userLabel(row)}
          {row.user?.email && row.user.name && (
            <Typography level="body-xs" sx={{ color: 'text.secondary' }}>
              {row.user.email}
            </Typography>
          )}
        </>
      ),
    },
    { id: 'package', label: 'Package', render: row => row.packageName ?? row.grantPackageId },
    {
      id: 'pending',
      label: 'Pending / cap',
      numeric: true,
      width: '8rem',
      render: row => `${row.pendingCount} / ${row.pendingCap}`,
    },
    { id: 'redeemed', label: 'Redeemed', numeric: true, width: '6.5rem', render: row => row.redeemedCount },
    {
      id: 'actions',
      label: 'Actions',
      width: '14rem',
      render: row => (
        <Stack direction="row" gap={1}>
          <Button
            size="sm"
            variant="outlined"
            onClick={() => setRaising(row)}
            data-testid={`inviters-raise-cap-btn-${row.id}`}
          >
            Raise cap
          </Button>
          <Button
            size="sm"
            variant="outlined"
            color="danger"
            onClick={() => setRevoking(row)}
            data-testid={`inviters-revoke-btn-${row.id}`}
          >
            Revoke
          </Button>
        </Stack>
      ),
    },
  ];

  return (
    <Stack gap={3} data-testid="inviters-section">
      <Typography level="body-sm" sx={{ color: 'text.secondary' }}>
        Let a user send invites that carry a package, up to a pending cap.
      </Typography>
      <AssignForm />
      <DataTable
        rows={data ?? []}
        columns={columns}
        getRowId={row => row.id}
        label="Inviters"
        minWidth="48rem"
        loading={isPending}
        error={error ? getErrorMessage(error) : undefined}
        onRetry={() => void refetch()}
        pagination={false}
        testId="inviters-table"
        rowTestId={row => `inviters-row-${row.id}`}
        empty={
          <EmptyState
            title="No inviters yet"
            description="Assign a package to a user to let them send invites."
            action={null}
          />
        }
      />
      {raising && <RaiseCapDialog row={raising} onClose={() => setRaising(null)} />}
      {revoking && <RevokeDialog row={revoking} onClose={() => setRevoking(null)} />}
    </Stack>
  );
};

export default InvitersSection;
