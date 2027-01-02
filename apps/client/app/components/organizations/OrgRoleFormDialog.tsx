import { type FC, type FormEvent, useId, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Stack,
  Textarea,
  Tooltip,
  Typography,
} from '@mui/joy';
import {
  isOrgRoleNameTaken,
  ORG_CUSTOM_ROLE_DESCRIPTION_MAX,
  ORG_CUSTOM_ROLE_NAME_MAX,
  type OrgPermission,
} from '@bike4mind/common';
import { useCreateOrgRole, useUpdateOrgRole, type OrgCustomRoleRow } from '@client/app/hooks/data/orgRoles';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { getErrorMessage } from '@client/app/utils/error';
import { diffPermissionSets } from '@client/app/utils/permissionDiff';
import OrgRoleDialogShell from './OrgRoleDialogShell';
import {
  builtInRoleTemplate,
  DUPLICABLE_BUILT_IN_ROLES,
  ORG_PERMISSION_OPTIONS,
  orgPermissionLabel,
  pluralPeople,
  sortOrgPermissions,
  type DuplicableBuiltInRole,
  type RoleTemplate,
} from './orgRolesModel';

const CANNOT_GRANT = "You can't give out a permission you don't have.";
const NAME_TAKEN = 'This team already has a role with that name.';

export type OrgRoleFormMode =
  | { mode: 'create'; startFrom?: DuplicableBuiltInRole; copyOf?: RoleTemplate }
  | { mode: 'edit'; role: OrgCustomRoleRow }
  | { mode: 'view'; role: RoleTemplate };

type OrgRoleFormDialogProps = {
  organizationId: string;
  form: OrgRoleFormMode;
  /** The team's custom roles, to catch a taken name before saving. */
  customRoles: readonly OrgCustomRoleRow[];
  /** What the viewer holds themselves; nothing else can be put into a role. */
  grantable: readonly OrgPermission[];
  onClose: () => void;
};

const copyName = (name: string) => `Copy of ${name}`.slice(0, ORG_CUSTOM_ROLE_NAME_MAX).trim();

const OrgRoleFormDialog: FC<OrgRoleFormDialogProps> = ({ organizationId, form, customRoles, grantable, onClose }) => {
  const id = useId();
  const saved = form.mode === 'create' ? null : form.role;
  const editing = form.mode === 'edit' ? form.role : null;
  const readOnly = form.mode === 'view';
  const copied =
    form.mode === 'create' ? (form.copyOf ?? (form.startFrom && builtInRoleTemplate(form.startFrom))) : null;
  const copyGrantable = (permissions: readonly OrgPermission[]) =>
    sortOrgPermissions(permissions.filter(permission => grantable.includes(permission)));

  const [startFrom, setStartFrom] = useState<DuplicableBuiltInRole | 'blank' | null>(
    form.mode === 'create' && !form.copyOf ? (form.startFrom ?? 'blank') : null
  );
  const [name, setName] = useState(saved?.name ?? (copied ? copyName(copied.name) : ''));
  const [description, setDescription] = useState(saved?.description ?? copied?.description ?? '');
  const [permissions, setPermissions] = useState<OrgPermission[]>(
    saved ? sortOrgPermissions(saved.permissions) : copyGrantable(copied?.permissions ?? [])
  );
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useCreateOrgRole(organizationId);
  const update = useUpdateOrgRole(organizationId);
  const busy = create.isPending || update.isPending;

  const trimmedName = name.trim();
  const trimmedDescription = description.trim();
  const nameTaken = !readOnly && !!trimmedName && isOrgRoleNameTaken(customRoles, trimmedName, editing?.id);
  const { granted, revoked } = diffPermissionSets(
    ORG_PERMISSION_OPTIONS.map(option => option.id),
    saved?.permissions ?? [],
    permissions
  );
  const permissionsChanged = !!editing && granted.length + revoked.length > 0;
  const needsReview = permissionsChanged && editing.memberCount > 0;
  const patch = editing && {
    ...(trimmedName !== editing.name && { name: trimmedName }),
    ...(trimmedDescription !== editing.description && { description: trimmedDescription }),
    ...(permissionsChanged && { permissions }),
  };

  const hint =
    (!trimmedName && 'Name the role.') ||
    (permissions.length === 0 && 'Pick at least one permission.') ||
    (patch && Object.keys(patch).length === 0 && 'Change something to save.') ||
    null;

  const pickStart = (next: DuplicableBuiltInRole | 'blank') => {
    setStartFrom(next);
    const template = next === 'blank' ? null : builtInRoleTemplate(next);
    setName(template ? copyName(template.name) : '');
    setDescription(template?.description ?? '');
    setPermissions(copyGrantable(template?.permissions ?? []));
  };

  const toggle = (permission: OrgPermission) =>
    setPermissions(current =>
      current.includes(permission)
        ? current.filter(each => each !== permission)
        : sortOrgPermissions([...current, permission])
    );

  const save = async () => {
    setError(null);
    try {
      if (editing) await update.mutateAsync({ roleId: editing.id, patch: patch ?? {} });
      else await create.mutateAsync({ name: trimmedName, description: trimmedDescription, permissions });
      onClose();
    } catch (caught) {
      setError(getErrorMessage(caught));
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (readOnly || hint || nameTaken || busy) return;
    if (needsReview) {
      setError(null);
      setReviewing(true);
      return;
    }
    void save();
  };

  const errorAlert = error && (
    <Alert color="danger" role="alert" data-testid="org-role-form-error">
      {error}
    </Alert>
  );

  if (reviewing && editing) {
    return (
      <OrgRoleDialogShell
        title="Change role permissions"
        onClose={onClose}
        busy={busy}
        width={460}
        testId="org-role-review-dialog"
      >
        <Typography level="body-md">This changes access for {pluralPeople(editing.memberCount)} right away.</Typography>
        <Stack gap={0.5}>
          {granted.length > 0 && (
            <Typography level="body-md" data-testid="org-role-review-added">
              <b>Added:</b> {granted.map(orgPermissionLabel).join(', ')}
            </Typography>
          )}
          {revoked.length > 0 && (
            <Typography level="body-md" data-testid="org-role-review-removed">
              <b>Removed:</b> {revoked.map(orgPermissionLabel).join(', ')}
            </Typography>
          )}
        </Stack>
        {errorAlert}
        <Stack direction="row" gap={1} justifyContent="flex-end">
          <Button
            variant="plain"
            color="neutral"
            autoFocus
            disabled={busy}
            onClick={() => {
              setError(null);
              setReviewing(false);
            }}
            data-testid="org-role-review-back-btn"
          >
            Back
          </Button>
          <Button loading={busy} onClick={() => void save()} data-testid="org-role-review-save-btn">
            Save permissions
          </Button>
        </Stack>
      </OrgRoleDialogShell>
    );
  }

  const title = form.mode === 'create' ? 'Create role' : form.mode === 'edit' ? 'Edit role' : form.role.name;
  const startOptions = [
    { value: 'blank' as const, label: 'Blank' },
    ...DUPLICABLE_BUILT_IN_ROLES.map(role => ({ value: role, label: builtInRoleTemplate(role).name })),
  ];

  return (
    <OrgRoleDialogShell title={title} onClose={onClose} busy={busy} testId="org-role-form-dialog">
      <Stack component="form" noValidate gap={2} onSubmit={submit}>
        <Stack component="fieldset" disabled={busy} gap={2} sx={{ border: 0, m: 0, p: 0, minWidth: 0 }}>
          {startFrom !== null && (
            <Stack gap={0.75} role="group" aria-labelledby={`${id}-start`}>
              <FormLabel component="span" id={`${id}-start`}>
                Start from
              </FormLabel>
              <Box
                sx={{
                  display: 'grid',
                  gap: 1,
                  gridTemplateColumns: { xs: '1fr 1fr', sm: 'repeat(auto-fit, minmax(8.75rem, 1fr))' },
                }}
              >
                {startOptions.map(({ value, label }) => (
                  <Button
                    key={value}
                    type="button"
                    size="sm"
                    color={startFrom === value ? 'primary' : 'neutral'}
                    variant={startFrom === value ? 'soft' : 'outlined'}
                    aria-pressed={startFrom === value}
                    disabled={busy}
                    onClick={() => pickStart(value)}
                    data-testid={`org-role-start-${value}`}
                  >
                    {label}
                  </Button>
                ))}
              </Box>
            </Stack>
          )}
          <FormControl error={nameTaken} disabled={busy}>
            <FormLabel>Name</FormLabel>
            <Input
              autoFocus
              value={name}
              readOnly={readOnly}
              onChange={event => setName(event.target.value)}
              slotProps={{ input: { maxLength: ORG_CUSTOM_ROLE_NAME_MAX, 'data-testid': 'org-role-name-input' } }}
            />
            {nameTaken && <FormHelperText data-testid="org-role-name-taken">{NAME_TAKEN}</FormHelperText>}
          </FormControl>
          <FormControl disabled={busy}>
            <FormLabel>{readOnly ? 'Description' : 'Description (optional)'}</FormLabel>
            <Textarea
              minRows={2}
              maxRows={4}
              value={description}
              readOnly={readOnly}
              onChange={event => setDescription(event.target.value)}
              slotProps={{
                textarea: {
                  maxLength: ORG_CUSTOM_ROLE_DESCRIPTION_MAX,
                  'data-testid': 'org-role-description-input',
                },
              }}
            />
          </FormControl>
          <Stack gap={1.25} role="group" aria-labelledby={`${id}-permissions`} data-testid="org-role-permissions">
            <FormLabel component="span" id={`${id}-permissions`}>
              Permissions
            </FormLabel>
            {ORG_PERMISSION_OPTIONS.map(option => {
              const lacking = !readOnly && !grantable.includes(option.id);
              const descriptionId = `${id}-${option.id}`;
              return (
                <Tooltip key={option.id} title={lacking ? CANNOT_GRANT : ''} placement="top-start">
                  <Box>
                    <Checkbox
                      checked={permissions.includes(option.id)}
                      disabled={readOnly || lacking || busy}
                      onChange={() => toggle(option.id)}
                      label={option.label}
                      slotProps={{
                        input: {
                          'aria-describedby': descriptionId,
                          'data-testid': `org-role-permission-${option.id}`,
                        } as Record<string, string>,
                      }}
                    />
                    <Typography id={descriptionId} level="body-xs" sx={{ pl: 3.75, color: 'text.secondary' }}>
                      {option.description}
                      {lacking && (
                        <Box component="span" sx={visuallyHidden}>
                          {` ${CANNOT_GRANT}`}
                        </Box>
                      )}
                    </Typography>
                  </Box>
                </Tooltip>
              );
            })}
          </Stack>
        </Stack>
        {/* Pinned over the shell's padding, so an error and Save stay in view while the permissions scroll. */}
        <Stack
          gap={1}
          sx={{
            position: 'sticky',
            bottom: { xs: '-1rem', sm: '-1.5rem' },
            zIndex: 1,
            mx: { xs: -2, sm: -3 },
            mb: { xs: -2, sm: -3 },
            px: { xs: 2, sm: 3 },
            py: 2,
            bgcolor: 'background.surface',
            borderTop: '1px solid',
            borderColor: 'divider',
          }}
        >
          {errorAlert}
          <Stack direction="row" gap={1} alignItems="center" justifyContent="flex-end" flexWrap="wrap">
            {!readOnly && hint && (
              <Typography
                level="body-sm"
                sx={{ mr: 'auto', flexBasis: { xs: '100%', sm: 'auto' }, color: 'text.secondary' }}
                data-testid="org-role-form-hint"
              >
                {hint}
              </Typography>
            )}
            <Button
              type="button"
              variant="plain"
              color="neutral"
              disabled={busy}
              onClick={onClose}
              data-testid="org-role-form-cancel-btn"
            >
              {readOnly ? 'Close' : 'Cancel'}
            </Button>
            {!readOnly && (
              <Button type="submit" disabled={!!hint || nameTaken} loading={busy} data-testid="org-role-form-save-btn">
                {!editing ? 'Create role' : needsReview ? 'Review changes' : 'Save changes'}
              </Button>
            )}
          </Stack>
        </Stack>
      </Stack>
    </OrgRoleDialogShell>
  );
};

export default OrgRoleFormDialog;
