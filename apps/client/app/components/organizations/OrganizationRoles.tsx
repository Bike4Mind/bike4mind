import { type FC, type ReactNode, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  Dropdown,
  IconButton,
  Menu,
  MenuButton,
  MenuItem,
  Sheet,
  Skeleton,
  Stack,
  Typography,
  type ChipProps,
} from '@mui/joy';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import {
  BUILT_IN_ORG_ROLE_NAMES,
  canManageOrgCustomRole,
  hasTeamOrgPermission,
  ORG_CUSTOM_ROLE_LIMIT,
  ORG_PERMISSIONS,
  type IOrganizationDocument,
} from '@bike4mind/common';
import { useTranslation } from 'react-i18next';
import { AdminPageHeader } from '@client/app/components/admin/shared';
import { useUser } from '@client/app/contexts/UserContext';
import { useOrgRoles, type OrgCustomRoleRow } from '@client/app/hooks/data/orgRoles';
import { byRoleName } from './memberRosterView';
import OrgRoleDeleteDialog from './OrgRoleDeleteDialog';
import OrgRoleFormDialog, { type OrgRoleFormMode } from './OrgRoleFormDialog';
import { BUILT_IN_ROLE_ROWS, builtInRoleTemplate, isDuplicableBuiltInRole, pluralPeople } from './orgRolesModel';

type OpenDialog = { kind: 'form'; form: OrgRoleFormMode } | { kind: 'delete'; role: OrgCustomRoleRow };
type RowAction = { label: string; danger?: boolean; dialog: OpenDialog };

const RoleRow: FC<{
  testId: string;
  name: string;
  color: ChipProps['color'];
  description: string;
  count: number;
  actions: readonly RowAction[];
  onAction: (dialog: OpenDialog, opener: HTMLElement | null) => void;
}> = ({ testId, name, color, description, count, actions, onAction }) => {
  const menuButton = useRef<HTMLButtonElement>(null);
  return (
    <Box
      role="listitem"
      data-testid={testId}
      sx={{
        display: 'grid',
        alignItems: 'center',
        columnGap: 1.5,
        rowGap: 0.5,
        px: 2,
        py: 1.25,
        gridTemplateColumns: { xs: 'minmax(0, 1fr) 2rem', sm: '12.5rem minmax(0, 1fr) 5.625rem 2rem' },
        gridTemplateAreas: {
          xs: '"name actions" "description description" "count count"',
          sm: '"name description count actions"',
        },
        borderBottom: '1px solid',
        borderColor: 'divider',
        '&:last-of-type': { borderBottom: 'none' },
      }}
    >
      <Box sx={{ gridArea: 'name', minWidth: 0 }}>
        <Chip
          size="sm"
          variant="soft"
          color={color}
          title={name}
          // The neutral soft fill is close to the surface in both themes; one step up keeps the chip visible.
          sx={{ maxWidth: '100%', ...(color === 'neutral' && { bgcolor: 'neutral.softHoverBg' }) }}
        >
          {name}
        </Chip>
      </Box>
      <Typography level="body-sm" sx={{ gridArea: 'description', color: 'text.secondary', overflowWrap: 'anywhere' }}>
        {description}
      </Typography>
      <Typography level="body-sm" sx={{ gridArea: 'count' }} data-testid={`${testId}-count`}>
        {pluralPeople(count)}
      </Typography>
      {actions.length > 0 && (
        <Box sx={{ gridArea: 'actions' }}>
          <Dropdown>
            <MenuButton
              ref={menuButton}
              slots={{ root: IconButton }}
              slotProps={{ root: { variant: 'plain', size: 'sm' } }}
              aria-label={`Actions for ${name}`}
              data-testid={`${testId}-menu-btn`}
            >
              <MoreVertIcon />
            </MenuButton>
            <Menu placement="bottom-end" size="sm">
              {actions.map(({ label, danger, dialog }) => (
                <MenuItem
                  key={label}
                  color={danger ? 'danger' : undefined}
                  onClick={() => onAction(dialog, menuButton.current)}
                  data-testid={`${testId}-${label.toLowerCase()}`}
                >
                  {label}
                </MenuItem>
              ))}
            </Menu>
          </Dropdown>
        </Box>
      )}
    </Box>
  );
};

const RoleSection: FC<{ title: string; testId: string; children: ReactNode }> = ({ title, testId, children }) => (
  <Stack gap={1} data-testid={testId}>
    <Typography level="title-md" component="h3">
      {title}
    </Typography>
    <Sheet variant="outlined" role="list" aria-label={title} sx={{ borderRadius: 'md', overflow: 'hidden' }}>
      {children}
    </Sheet>
  </Stack>
);

const LoadingRows: FC = () => (
  <Sheet variant="outlined" sx={{ borderRadius: 'md', p: 2 }} aria-busy data-testid="org-roles-loading">
    <Stack gap={2}>
      {BUILT_IN_ROLE_ROWS.map(({ role }) => (
        <Skeleton key={role} variant="rectangular" height="1.5rem" sx={{ borderRadius: 'sm' }} />
      ))}
    </Stack>
  </Sheet>
);

/** The Roles tab: what each built-in role can do, and the team's own roles. The page mounts it only with `manageRoles`. */
const OrganizationRoles: FC<{ organization: IOrganizationDocument }> = ({ organization }) => {
  const { t } = useTranslation();
  const { currentUser } = useUser();
  const { data, isError, isFetching, refetch } = useOrgRoles(organization.id);
  const [open, setOpen] = useState<OpenDialog | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const createButton = useRef<HTMLButtonElement>(null);

  const actor = currentUser ?? { id: '' };
  // The team-only check, like canManageOrgCustomRole: a platform roster delegate's reach is not theirs to give out.
  const grantable = ORG_PERMISSIONS.filter(permission => hasTeamOrgPermission(actor, organization, permission));
  const customRoles = byRoleName(data?.customRoles);
  const atLimit = customRoles.length >= ORG_CUSTOM_ROLE_LIMIT;

  const openDialog = (dialog: OpenDialog, from: HTMLElement | null) => {
    opener.current = from;
    setOpen(dialog);
  };
  const closeDialog = () => {
    setOpen(null);
    // After the modal has released its focus trap. A deleted role takes its menu button with it.
    requestAnimationFrame(() =>
      (opener.current?.isConnected ? opener.current : createButton.current)?.focus({ preventScroll: true })
    );
  };

  const duplicate = (label: string, form: OrgRoleFormMode): RowAction[] =>
    atLimit ? [] : [{ label, dialog: { kind: 'form', form } }];

  const customRoleActions = (role: OrgCustomRoleRow): RowAction[] =>
    canManageOrgCustomRole(actor, organization, role)
      ? [
          { label: 'Edit', dialog: { kind: 'form', form: { mode: 'edit', role } } },
          ...duplicate('Duplicate', { mode: 'create', copyOf: role }),
          { label: 'Delete', danger: true, dialog: { kind: 'delete', role } },
        ]
      : [
          { label: 'View', dialog: { kind: 'form', form: { mode: 'view', role } } },
          ...duplicate('Duplicate', { mode: 'create', copyOf: role }),
        ];

  return (
    <Stack gap={3} data-testid="organization-roles">
      <AdminPageHeader
        level="section"
        title={t('organization.tabs.roles')}
        description={t('organization.descriptions.roles')}
        actions={
          <Button
            ref={createButton}
            disabled={!data || atLimit}
            onClick={event => openDialog({ kind: 'form', form: { mode: 'create' } }, event.currentTarget)}
            data-testid="org-role-create-btn"
          >
            Create role
          </Button>
        }
      />
      {atLimit && (
        <Typography level="body-sm" sx={{ color: 'text.secondary' }} data-testid="org-roles-limit">
          {`This team has ${ORG_CUSTOM_ROLE_LIMIT} custom roles, the most allowed. Delete one to add another.`}
        </Typography>
      )}
      {!data && isError && (
        <Alert
          color="danger"
          role="alert"
          data-testid="org-roles-error"
          endDecorator={
            <Button
              size="sm"
              variant="soft"
              color="danger"
              loading={isFetching}
              onClick={() => void refetch()}
              data-testid="org-roles-retry-btn"
            >
              Try again
            </Button>
          }
        >
          {"Couldn't load roles."}
        </Alert>
      )}
      {!data && !isError && <LoadingRows />}
      {data && (
        <>
          <RoleSection title="Built-in roles" testId="org-roles-built-in">
            {BUILT_IN_ROLE_ROWS.map(({ role, description, color }) => (
              <RoleRow
                key={role}
                testId={`org-role-row-${role}`}
                name={BUILT_IN_ORG_ROLE_NAMES[role]}
                color={color}
                description={description}
                count={data.builtInCounts[role]}
                actions={
                  isDuplicableBuiltInRole(role)
                    ? [
                        {
                          label: 'View',
                          dialog: { kind: 'form', form: { mode: 'view', role: builtInRoleTemplate(role) } },
                        },
                        ...duplicate('Duplicate', { mode: 'create', startFrom: role }),
                      ]
                    : []
                }
                onAction={openDialog}
              />
            ))}
          </RoleSection>
          <RoleSection title="Custom roles" testId="org-roles-custom">
            {customRoles.length === 0 ? (
              <Typography level="body-sm" sx={{ p: 2, color: 'text.secondary' }} data-testid="org-roles-empty">
                No custom roles yet. Create one, or duplicate a built-in role and change it.
              </Typography>
            ) : (
              customRoles.map(role => (
                <RoleRow
                  key={role.id}
                  testId={`org-role-row-${role.id}`}
                  name={role.name}
                  color="success"
                  description={role.description}
                  count={role.memberCount}
                  actions={customRoleActions(role)}
                  onAction={openDialog}
                />
              ))
            )}
          </RoleSection>
        </>
      )}
      {open?.kind === 'form' && (
        <OrgRoleFormDialog
          organizationId={organization.id}
          form={open.form}
          customRoles={customRoles}
          grantable={grantable}
          onClose={closeDialog}
        />
      )}
      {open?.kind === 'delete' && (
        <OrgRoleDeleteDialog organizationId={organization.id} role={open.role} onClose={closeDialog} />
      )}
    </Stack>
  );
};

export default OrganizationRoles;
