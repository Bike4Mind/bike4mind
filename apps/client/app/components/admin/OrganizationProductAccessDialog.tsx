import React, { useState } from 'react';
import { Box, Checkbox, Typography } from '@mui/joy';
import type { IOrganizationDocument, WithId } from '@bike4mind/common';
import {
  useOrgProductAccess,
  useUpdateOrgProductAccess,
  type OrgProductAccess,
} from '@client/app/hooks/data/adminOrganizations';
import { ActionDialog, ADMIN_REASON_PRESETS, ErrorState, LoadingState, undoAdminReason, useUndoToast } from './shared';

const productRows = (access: OrgProductAccess): string[] =>
  [...new Set([...access.grantable, ...access.entitlements])].sort();

function rowNote(key: string, selected: boolean, access: OrgProductAccess): string | null {
  const stored = access.entitlements.includes(key);
  if (selected && !stored) return 'Will be added';
  if (!selected && stored) return 'Will be removed';
  if (!access.grantable.includes(key)) return 'Not available in this deployment. You can only remove it.';
  if (access.planEntitlements.includes(key)) return "Already included in this organization's plan";
  return null;
}

type ProductListProps = {
  access: OrgProductAccess;
  selected: readonly string[];
  disabled: boolean;
  onToggle: (key: string) => void;
};

function ProductList({ access, selected, disabled, onToggle }: ProductListProps) {
  return (
    <Box
      role="group"
      aria-label="Products"
      data-testid="org-product-access-list"
      sx={{
        flexShrink: 0,
        maxHeight: '20rem',
        overflowY: 'auto',
        border: '1px solid',
        borderColor: 'admin.border',
        borderRadius: 'lg',
      }}
    >
      {productRows(access).map(key => {
        const checked = selected.includes(key);
        const note = rowNote(key, checked, access);
        const noteId = `org-product-access-note-${key}`;
        return (
          <Box
            key={key}
            data-testid={`org-product-access-row-${key}`}
            sx={{
              position: 'relative',
              px: 1.5,
              py: 1.25,
              minHeight: '2.75rem',
              '&:not(:last-child)': { borderBottom: '1px solid', borderColor: 'admin.border' },
              '&:hover': { bgcolor: 'admin.surfaceSubtle' },
            }}
          >
            {/* `overlay` stretches the checkbox's hit area over the whole row, note included. */}
            <Checkbox
              overlay
              size="sm"
              label={key}
              checked={checked}
              disabled={disabled}
              onChange={() => onToggle(key)}
              slotProps={{
                label: { sx: { fontWeight: 500, overflowWrap: 'anywhere' } },
                input: {
                  'aria-describedby': note ? noteId : undefined,
                  ...{ 'data-testid': `org-product-access-checkbox-${key}` },
                },
              }}
            />
            {note && (
              <Typography id={noteId} level="body-xs" sx={{ pl: 3.25, color: 'admin.inkMuted' }}>
                {note}
              </Typography>
            )}
          </Box>
        );
      })}
    </Box>
  );
}

type OrganizationProductAccessDialogProps = {
  organization: WithId<IOrganizationDocument>;
  onClose: () => void;
};

/** Grants products to every member of an organization. Independent of its plan, seats and credits. */
export function OrganizationProductAccessDialog({ organization, onClose }: OrganizationProductAccessDialogProps) {
  const { id: organizationId, name } = organization;
  const { data: access, isError, isFetching, refetch } = useOrgProductAccess(organizationId);
  const update = useUpdateOrgProductAccess();
  const showUndo = useUndoToast();
  const [draft, setDraft] = useState<string[] | null>(null);

  const selected = draft ?? access?.entitlements ?? [];
  const added = access ? selected.filter(key => !access.entitlements.includes(key)).sort() : [];
  const removed = access ? access.entitlements.filter(key => !selected.includes(key)) : [];
  const hasProducts = !!access && productRows(access).length > 0;
  const audience = `for ${access?.memberCount ?? 0} member${access?.memberCount === 1 ? '' : 's'}`;
  const preview = [
    added.length > 0 && `Adding ${added.join(', ')} ${audience}.`,
    removed.length > 0 && `Removing ${removed.join(', ')} ${audience}.`,
  ]
    .filter(Boolean)
    .join(' ');

  const toggle = (key: string) =>
    setDraft(selected.includes(key) ? selected.filter(held => held !== key) : [...selected, key]);

  const save = async (reason: string) => {
    if (!access) return;
    const before = access.entitlements;
    await update.mutateAsync({ organizationId, entitlements: selected, expectedEntitlements: before, reason });
    onClose();
    // A product this deployment does not know can be removed but not granted again, so there is nothing to undo to.
    const canUndo = removed.every(key => access.grantable.includes(key));
    showUndo({
      message: 'Product access updated',
      onUndo: canUndo
        ? async () => {
            await update.mutateAsync({
              organizationId,
              entitlements: before,
              expectedEntitlements: selected,
              reason: undoAdminReason(reason),
            });
          }
        : undefined,
    });
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={`Product access for ${name}`}
      description="Every member gets these products while they belong to the organization. This does not add a plan, seats or credits."
      reasonPresets={ADMIN_REASON_PRESETS.orgProductAccess}
      reasonRequired={hasProducts}
      confirmLabel="Save product access"
      blockedReason={preview ? null : 'Change at least one product.'}
      pending={update.isPending}
      onConfirm={save}
      data-testid="org-product-access-dialog"
    >
      {!access && !isError && <LoadingState label="Loading product access" />}
      {!access && isError && (
        <ErrorState
          message="Product access could not be loaded."
          onRetry={() => void refetch()}
          retrying={isFetching}
        />
      )}
      {access && !hasProducts && (
        <Typography level="body-sm" data-testid="org-product-access-empty">
          No products can be granted in this deployment.
        </Typography>
      )}
      {access && hasProducts && (
        <>
          <ProductList access={access} selected={selected} disabled={update.isPending} onToggle={toggle} />
          <Box role="status" aria-live="polite" data-testid="org-product-access-preview">
            {preview && (
              <Typography
                level="body-sm"
                sx={{
                  px: 1.5,
                  py: 1.25,
                  bgcolor: 'admin.surfaceSubtle',
                  border: '1px solid',
                  borderColor: 'admin.border',
                  borderRadius: 'md',
                  overflowWrap: 'anywhere',
                }}
              >
                {preview}
              </Typography>
            )}
          </Box>
        </>
      )}
    </ActionDialog>
  );
}
