import { useState } from 'react';
import { Box, Button, Chip, ListDivider, MenuItem, Stack, Tooltip, Typography } from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import EditIcon from '@mui/icons-material/Edit';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { isGrantPackageExpired, type IGrantPackageDocument } from '@bike4mind/common';
import {
  ActionDialog,
  ADMIN_REASON_PRESETS,
  AdminPageHeader,
  DataTable,
  EmptyState,
  FilterBar,
  RowActionsMenu,
  StatusChip,
  type DataColumn,
} from '@client/app/components/admin/shared';
import {
  deleteGrantPackage,
  fetchGrantPackages,
  GRANT_PACKAGES_QUERY_KEY,
  type GrantPackageRow,
  type GrantPackageStatusFilter,
} from '@client/app/utils/grantPackageAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import { PACKAGES_SEARCH_KEYS, PACKAGES_STATUSES } from '../../inviteCenterSearch';
import { useAdminListUrlState } from '../../shared/useAdminListUrlState';
import { GrantPackageGrants } from '../shared/GrantPackageGrants';
import { GrantPackageFormModal } from './GrantPackageFormModal';
import { capState } from './capState';

const formatCount = (value: number) => value.toLocaleString('en-US');
const capLabel = (used: number, cap: number | null) =>
  cap === null ? `${formatCount(used)} / unlimited` : `${formatCount(used)} / ${formatCount(cap)}`;

/**
 * Why Delete is off for the row, from what the list already knows; the server's 409 is the authority.
 * Not `redeemedTotal`: erasure deletes redemption rows and keeps the counter, so it can outlive them.
 */
const deleteBlockedReason = (row: GrantPackageRow): string | null => {
  if (row.active) return 'Deactivate it first';
  const used = [
    row.usage?.codes ? `${formatCount(row.usage.codes)} ${row.usage.codes === 1 ? 'code' : 'codes'}` : null,
    row.usage?.partnerDomains
      ? `${formatCount(row.usage.partnerDomains)} partner ${row.usage.partnerDomains === 1 ? 'domain' : 'domains'}`
      : null,
  ].filter(Boolean);
  return used.length ? `Used by ${used.join(' and ')}` : null;
};

const columns: DataColumn<GrantPackageRow>[] = [
  {
    id: 'name',
    label: 'Name',
    render: row => (
      <>
        {row.name}
        {row.legacy && (
          <Chip size="sm" variant="soft" sx={{ ml: 1 }} data-testid={`grant-package-legacy-chip-${row.id}`}>
            Legacy
          </Chip>
        )}
      </>
    ),
  },
  { id: 'credits', label: 'Credits', numeric: true, width: '5.5rem', render: row => formatCount(row.credits) },
  {
    id: 'grants',
    label: 'Grants',
    width: '14rem',
    render: row => (
      // Storage and landing have their own columns here.
      <GrantPackageGrants
        pkg={{ tags: row.tags, entitlements: row.entitlements }}
        testId={`grant-package-grants-${row.id}`}
      />
    ),
  },
  {
    id: 'storage',
    label: 'Storage',
    numeric: true,
    width: '6rem',
    render: row => (
      <span data-testid={`grant-package-storage-${row.id}`}>
        {row.storageMb != null ? `${formatCount(row.storageMb)} MB` : 'Default'}
      </span>
    ),
  },
  {
    id: 'landing',
    label: 'Landing',
    width: '9rem',
    render: row => <span data-testid={`grant-package-landing-${row.id}`}>{row.landingPath || 'Default'}</span>,
  },
  {
    id: 'assignable',
    label: 'Assignable',
    width: '8rem',
    render: row =>
      row.inviterDefaultPendingCap != null ? (
        <Tooltip title="Can be assigned to inviters; each new assignment starts with this many open invites">
          <Chip size="sm" variant="soft" color="success" data-testid={`grant-package-assignable-${row.id}`}>
            Inviters: {formatCount(row.inviterDefaultPendingCap)}
          </Chip>
        </Tooltip>
      ) : (
        <span data-testid={`grant-package-not-assignable-${row.id}`}>-</span>
      ),
  },
  {
    id: 'total',
    label: 'Redeemed',
    numeric: true,
    width: '7.5rem',
    render: row => capLabel(row.redeemedTotal, row.totalCap),
  },
  {
    id: 'today',
    label: 'Today',
    numeric: true,
    width: '6rem',
    render: row => (row.dailyCap === null ? '-' : capLabel(row.redeemedToday, row.dailyCap)),
  },
  {
    id: 'capHits',
    label: 'Cap hits',
    numeric: true,
    width: '5.5rem',
    render: row => (
      <Tooltip title={row.lastCapHitAt ? `Last refused ${new Date(row.lastCapHitAt).toUTCString()}` : 'Never refused'}>
        <span data-testid={`grant-package-cap-hits-${row.id}`}>{formatCount(row.capHits)}</span>
      </Tooltip>
    ),
  },
  {
    id: 'codes',
    label: 'Codes',
    numeric: true,
    width: '8rem',
    render: row =>
      row.usage ? (
        <Tooltip title="Active codes (not expired, and not yet used unless unlimited-use) out of all codes linked to this package">
          <span data-testid={`grant-package-codes-${row.id}`}>
            {formatCount(row.usage.activeCodes)} active / {formatCount(row.usage.codes)}
          </span>
        </Tooltip>
      ) : (
        '-'
      ),
  },
  {
    id: 'partnerDomains',
    label: 'Partner domains',
    numeric: true,
    width: '8.5rem',
    render: row =>
      row.usage ? (
        <Tooltip
          title={`${formatCount(row.usage.enabledPartnerDomains)} enabled out of ${formatCount(row.usage.partnerDomains)} linked partner signup rules`}
        >
          <span data-testid={`grant-package-domains-${row.id}`}>{formatCount(row.usage.enabledPartnerDomains)}</span>
        </Tooltip>
      ) : (
        '-'
      ),
  },
  {
    id: 'expiresAt',
    label: 'Expires',
    width: '8rem',
    render: row => (
      <span data-testid={`grant-package-expires-${row.id}`}>
        {row.expiresAt ? new Date(row.expiresAt).toLocaleDateString('en-US', { timeZone: 'UTC' }) : 'Never'}
      </span>
    ),
  },
  {
    id: 'nextCodeExpiry',
    label: 'Next code expiry',
    width: '9rem',
    render: row => (
      <Tooltip title="The soonest expiry among linked active codes">
        <span data-testid={`grant-package-next-expiry-${row.id}`}>
          {row.usage?.nextCodeExpiry ? new Date(row.usage.nextCodeExpiry).toLocaleDateString('en-US') : '-'}
        </span>
      </Tooltip>
    ),
  },
  {
    id: 'status',
    label: 'Status',
    width: '10rem',
    render: row => {
      const cap = capState(row);
      return (
        <Stack direction="row" gap={0.5} flexWrap="wrap">
          <StatusChip tone={row.active ? 'good' : 'neutral'} label={row.active ? 'Active' : 'Inactive'} dot />
          {isGrantPackageExpired(row) && (
            <StatusChip tone="warn" label="Expired" data-testid={`grant-package-expired-${row.id}`} />
          )}
          {cap && (
            <StatusChip
              tone="warn"
              label={cap === 'total' ? 'Cap reached' : 'Daily cap reached'}
              data-testid={`grant-package-cap-reached-${row.id}`}
            />
          )}
        </Stack>
      );
    },
  },
];

const STATUS_FILTERS = [
  {
    id: 'status',
    label: 'Status',
    options: [
      { value: 'active', label: 'Active' },
      { value: 'inactive', label: 'Inactive' },
      { value: 'all', label: 'All' },
    ],
  },
] as const;

const GrantPackagesTab = ({ embedded = false }: { embedded?: boolean }) => {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<IGrantPackageDocument | null>(null);
  const [deleting, setDeleting] = useState<GrantPackageRow | null>(null);
  const [deleteBlocked, setDeleteBlocked] = useState<string | null>(null);

  const [listState, setListState] = useAdminListUrlState(PACKAGES_SEARCH_KEYS);
  const status: GrantPackageStatusFilter =
    PACKAGES_STATUSES.find(value => value === listState.filters.status) ?? 'active';

  const { data, isPending, error, refetch } = useQuery({
    queryKey: [GRANT_PACKAGES_QUERY_KEY, { page, pageSize, usage: true, status }],
    queryFn: () => fetchGrantPackages({ page, limit: pageSize, usage: true, status }),
  });

  const openForm = (pkg: IGrantPackageDocument | null) => {
    setEditing(pkg);
    setFormOpen(true);
  };

  const createButton = (
    <Button
      startDecorator={<AddIcon />}
      onClick={() => openForm(null)}
      disabled={!data}
      data-testid="grant-packages-create-btn"
    >
      Create package
    </Button>
  );

  return (
    <Box sx={embedded ? undefined : { px: 3, py: 2 }}>
      <AdminPageHeader
        level={embedded ? 'section' : 'page'}
        title="Grant packages"
        count={data?.meta.total}
        description="Signup credits that invite codes and partner rules draw from, with optional caps."
        actions={createButton}
      />
      <FilterBar
        state={{ ...listState, filters: { status } }}
        filters={STATUS_FILTERS}
        search={false}
        onChange={patch => {
          const next = patch.filters?.status;
          setListState({ filters: { status: !next || next === 'active' ? '' : next } });
          setPage(1);
        }}
      />
      <DataTable
        rows={data?.data ?? []}
        columns={columns}
        getRowId={row => row.id}
        label="Grant packages"
        minWidth="116rem"
        loading={isPending}
        error={error ? getErrorMessage(error) : undefined}
        onRetry={() => void refetch()}
        testId="grant-packages-table"
        rowTestId={row => `grant-package-row-${row.id}`}
        onRowActivate={row => openForm(row)}
        rowActions={row => {
          const blocked = deleteBlockedReason(row);
          return (
            <RowActionsMenu
              testId={`grant-package-actions-${row.id}`}
              ariaLabel={`Actions for ${row.name}`}
              stopRowClick
            >
              <MenuItem onClick={() => openForm(row)} data-testid={`grant-package-edit-item-${row.id}`}>
                <EditIcon />
                Edit package
              </MenuItem>
              <ListDivider />
              <MenuItem
                color="danger"
                disabled={!!blocked}
                onClick={() => {
                  setDeleteBlocked(null);
                  setDeleting(row);
                }}
                data-testid={`grant-package-delete-item-${row.id}`}
              >
                <DeleteOutlineIcon />
                <Stack>
                  Delete package
                  {blocked && (
                    <Typography level="body-xs" data-testid={`grant-package-delete-reason-${row.id}`}>
                      {blocked}
                    </Typography>
                  )}
                </Stack>
              </MenuItem>
            </RowActionsMenu>
          );
        }}
        empty={
          <EmptyState
            title={status === 'all' ? 'No grant packages yet' : `No ${status} grant packages`}
            description={
              status === 'all'
                ? 'Create one to give invite signups a capped credit grant.'
                : 'The Status filter shows the rest.'
            }
            action={createButton}
          />
        }
        pagination={{
          page,
          pageSize,
          total: data?.meta.total ?? 0,
          onPageChange: setPage,
          onPageSizeChange: size => {
            setPageSize(size);
            setPage(1);
          },
        }}
      />
      {data && (
        <Typography level="body-xs" sx={{ mt: 1, color: 'text.tertiary' }}>
          Packages above {formatCount(data.reasonPolicy.singleGrantCredits)} credits per signup, or able to hand out
          more than {formatCount(data.reasonPolicy.dailyTotalCredits)} in total, need a reason.
        </Typography>
      )}
      {deleting && (
        <ActionDialog
          open
          tone="danger"
          title="Delete package"
          description="Removes this package and its daily counts. Packages that codes, partner domains, assignments or redemptions still reference cannot be deleted."
          reasonPresets={ADMIN_REASON_PRESETS.grantPackageDelete}
          typedConfirm={{ expected: deleting.name, noun: 'package name', lead: 'This cannot be undone.' }}
          confirmLabel="Delete package"
          blockedReason={deleteBlocked}
          onClose={() => setDeleting(null)}
          onConfirm={async reason => {
            setDeleteBlocked(null);
            try {
              await deleteGrantPackage(deleting.id, reason);
            } catch (caught) {
              // ActionDialog swallows a rejection, so a refusal is shown beside Confirm instead of a toast.
              setDeleteBlocked(getErrorMessage(caught));
              return;
            }
            toast.success(`Deleted ${deleting.name}`);
            setDeleting(null);
            void queryClient.invalidateQueries({ queryKey: [GRANT_PACKAGES_QUERY_KEY] });
          }}
          data-testid="grant-package-delete-dialog"
        />
      )}
      {formOpen && data && (
        <GrantPackageFormModal
          open
          editing={editing}
          reasonPolicy={data.reasonPolicy}
          onClose={() => setFormOpen(false)}
          onSaved={() => void queryClient.invalidateQueries({ queryKey: [GRANT_PACKAGES_QUERY_KEY] })}
          onCreated={() => {
            // New packages are always active, so the Inactive view would never show the row.
            if (status !== 'inactive') return;
            setListState({ filters: { status: '' } });
            setPage(1);
          }}
        />
      )}
    </Box>
  );
};

export default GrantPackagesTab;
