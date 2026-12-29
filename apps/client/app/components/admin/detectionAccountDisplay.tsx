import React from 'react';
import { Link } from '@tanstack/react-router';
import { Typography } from '@mui/joy';
import type { ShadowDetectionAccountStatus } from '@bike4mind/common';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';

export const ACCOUNT_STATUS_DISPLAY: Record<ShadowDetectionAccountStatus, { label: string; tone: AdminStatusTone }> = {
  active: { label: 'Active', tone: 'good' },
  suspended: { label: 'Suspended', tone: 'bad' },
  deleted: { label: 'Deleted', tone: 'neutral' },
  missing: { label: 'Not found', tone: 'neutral' },
};

export const countOf = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

/** A link to an account's admin page: its id, or `label` when something more readable is known. */
export const UserLink: React.FC<{ userId: string; testId: string; label?: string }> = ({ userId, testId, label }) => (
  <Link to="/admin/users/$userId" params={{ userId }} data-testid={testId} style={{ textDecoration: 'none' }}>
    <Typography
      level={label ? 'body-sm' : 'body-xs'}
      fontFamily={label ? undefined : 'code'}
      noWrap
      sx={{ color: 'admin.link' }}
    >
      {label ?? userId}
    </Typography>
  </Link>
);
