import React, { useState } from 'react';
import { Alert, Stack, Typography } from '@mui/joy';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useApplyPackageToExistingUser } from '@client/app/hooks/data/delegatedInvites';
import { getErrorMessage } from '@client/app/utils/error';
import { ActionDialog, ADMIN_REASON_PRESETS } from '../../../shared';
import GrantPackageSelect, { useSelectedGrantPackage } from '../../../InviteCenter/shared/GrantPackageSelect';
import { GrantPackageGrants } from '../../../InviteCenter/shared/GrantPackageGrants';
import type { ProfileDialogProps } from './profileActions';
import { displayName } from '../userProfileModel';

/** Gives an existing account a package's entitlements, tags, storage, landing and credits, once per package. */
export const ApplyPackageDialog: React.FC<ProfileDialogProps> = ({ user, onClose }) => {
  const queryClient = useQueryClient();
  const apply = useApplyPackageToExistingUser();
  const [packageId, setPackageId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = useSelectedGrantPackage(packageId);

  const handleConfirm = async (reason: string) => {
    if (!packageId) return;
    setError(null);
    try {
      const result = await apply.mutateAsync({ userId: user.id, grantPackageId: packageId, reason });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users', user.id] });
      toast.success(
        `Package applied${result.credits > 0 ? `: ${result.credits.toLocaleString()} credits granted` : ''}`
      );
      onClose();
    } catch (caught) {
      // A held grant answers 409 with what to do instead, so the message stays in the dialog.
      setError(getErrorMessage(caught));
    }
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Apply package"
      description={`Gives ${displayName(user)} the package's entitlements, tags, storage, landing page and credits. A user can redeem a package once.`}
      reasonPresets={ADMIN_REASON_PRESETS.grantPackage}
      confirmLabel="Apply package"
      blockedReason={packageId ? null : 'Pick a package to apply.'}
      pending={apply.isPending}
      onConfirm={handleConfirm}
      data-testid="apply-package-dialog"
    >
      <GrantPackageSelect value={packageId} onChange={setPackageId} testId="apply-package-select" />
      {selected && (
        <Stack gap={0.5}>
          <Typography level="body-sm">Grants</Typography>
          <GrantPackageGrants pkg={selected} testId="apply-package-grants" />
        </Stack>
      )}
      {error && (
        <Alert color="danger" data-testid="apply-package-error">
          {error}
        </Alert>
      )}
    </ActionDialog>
  );
};
