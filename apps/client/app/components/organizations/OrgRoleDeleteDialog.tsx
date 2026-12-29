import { type FC, useState } from 'react';
import { Alert, Button, Stack, Typography } from '@mui/joy';
import { useDeleteOrgRole, type OrgCustomRoleRow } from '@client/app/hooks/data/orgRoles';
import { getErrorMessage } from '@client/app/utils/error';
import OrgRoleDialogShell from './OrgRoleDialogShell';
import { pluralPeople } from './orgRolesModel';

const OrgRoleDeleteDialog: FC<{ organizationId: string; role: OrgCustomRoleRow; onClose: () => void }> = ({
  organizationId,
  role,
  onClose,
}) => {
  const remove = useDeleteOrgRole(organizationId);
  const [error, setError] = useState<string | null>(null);
  const held = role.memberCount > 0;

  const confirm = async () => {
    setError(null);
    try {
      await remove.mutateAsync(role.id);
      onClose();
    } catch (caught) {
      setError(getErrorMessage(caught));
    }
  };

  return (
    <OrgRoleDialogShell
      title="Delete role"
      onClose={onClose}
      busy={remove.isPending}
      width={460}
      testId="org-role-delete-dialog"
    >
      <Typography level="body-md" sx={{ overflowWrap: 'anywhere' }}>
        {held
          ? `${role.name} is held by ${pluralPeople(role.memberCount)}. Give them another role before deleting it.`
          : `Delete ${role.name}? Nobody holds it, so no one loses access.`}
      </Typography>
      {error && (
        <Alert color="danger" role="alert" data-testid="org-role-delete-error">
          {error}
        </Alert>
      )}
      <Stack direction="row" gap={1} justifyContent="flex-end" flexWrap="wrap">
        <Button
          variant="plain"
          color="neutral"
          autoFocus
          disabled={remove.isPending}
          onClick={onClose}
          data-testid="org-role-delete-cancel-btn"
        >
          Cancel
        </Button>
        <Button
          color="danger"
          disabled={held}
          loading={remove.isPending}
          onClick={() => void confirm()}
          data-testid="org-role-delete-confirm-btn"
        >
          Delete role
        </Button>
      </Stack>
    </OrgRoleDialogShell>
  );
};

export default OrgRoleDeleteDialog;
