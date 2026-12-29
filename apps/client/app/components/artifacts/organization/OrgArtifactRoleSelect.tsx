import React from 'react';
import { Option, Select } from '@mui/joy';
import type { OrgArtifactRole } from '@bike4mind/common';

const NO_ACCESS = 'none';
const ROLE_LABELS: Record<OrgArtifactRole | typeof NO_ACCESS, string> = {
  none: 'No access',
  view: 'Can view',
  edit: 'Can edit',
  manage: 'Can manage',
};

export type OrgArtifactRoleSelectProps<Role extends OrgArtifactRole> = {
  value: Role | null;
  roles: readonly Role[];
  onChange: (role: Role | null) => void;
  disabled?: boolean;
  'aria-label': string;
  'data-testid': string;
};

/** Picks what someone may do with a copy. Null is "No access". */
export function OrgArtifactRoleSelect<Role extends OrgArtifactRole>({
  value,
  roles,
  onChange,
  disabled,
  'aria-label': ariaLabel,
  'data-testid': testId,
}: OrgArtifactRoleSelectProps<Role>) {
  return (
    <Select<Role | typeof NO_ACCESS>
      size="sm"
      value={value ?? NO_ACCESS}
      disabled={disabled}
      onChange={(event, next) => {
        // Joy also calls this with no event when the options change under it.
        if (event && next !== null) onChange(next === NO_ACCESS ? null : next);
      }}
      sx={{ minWidth: '8.5rem', flex: 'none' }}
      slotProps={{ button: { 'aria-label': ariaLabel, 'data-testid': testId } as Record<string, unknown> }}
    >
      {[NO_ACCESS, ...roles].map(role => (
        <Option key={role} value={role as Role | typeof NO_ACCESS}>
          {ROLE_LABELS[role as Role | typeof NO_ACCESS]}
        </Option>
      ))}
    </Select>
  );
}
