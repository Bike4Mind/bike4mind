import React from 'react';
import { Button, Skeleton, Stack, Typography } from '@mui/joy';
import { EMAIL_CATEGORY_LABELS, type EmailPreferencesView } from '@bike4mind/common';
import { useAdminUserEmailPreferences } from '@client/app/hooks/data/adminUserEmailPreferences';
import { ErrorState, Fact, SectionCard, StatusChip, formatUtcDay } from '../../../shared';
import { AdminPermissionAction } from '../../../shared/MissingPermission';
import type { ProfileAction } from '../actions/profileActions';

const day = (value: string | Date): string => formatUtcDay(new Date(value));

/** What a reset could change: a cleared "Unsubscribe from all" (not while suppressed) or any category. */
export const resettableHint = (view: EmailPreferencesView): string | null => {
  if (view.unsubscribedCategories.length > 0) return null;
  if (view.globalUnsubscribe && !view.suppression) return null;
  return view.suppression ? 'Address is suppressed' : 'Nothing to reset';
};

const suppressionText = (suppression: NonNullable<EmailPreferencesView['suppression']>): string =>
  `${suppression.reason === 'complaint' ? 'Reported as spam' : 'Bounced'} on ${day(suppression.at)}`;

const PreferenceFacts: React.FC<{ view: EmailPreferencesView }> = ({ view }) => (
  <>
    <Fact label="All marketing email" data-testid="user-profile-fact-email-global">
      <Stack direction="row" alignItems="center" gap={0.75} flexWrap="wrap">
        <StatusChip
          tone={view.globalUnsubscribe ? 'warn' : 'good'}
          label={view.globalUnsubscribe ? 'Unsubscribed' : 'Subscribed'}
        />
        {view.globalUnsubscribe && view.unsubscribedAt && (
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
            {`since ${day(view.unsubscribedAt)}`}
          </Typography>
        )}
      </Stack>
    </Fact>
    <Fact label="Unsubscribed categories" data-testid="user-profile-fact-email-categories">
      {view.unsubscribedCategories.length > 0 ? (
        <Stack direction="row" gap={0.75} flexWrap="wrap">
          {view.unsubscribedCategories.map(category => (
            <StatusChip key={category} tone="neutral" label={EMAIL_CATEGORY_LABELS[category]} />
          ))}
        </Stack>
      ) : (
        'None'
      )}
    </Fact>
    <Fact label="Suppression" data-testid="user-profile-fact-email-suppression">
      {view.suppression ? suppressionText(view.suppression) : 'None'}
    </Fact>
  </>
);

/** The user's campaign email opt-outs, with the support reset (DESIGN_GUIDE.md section 5). */
export const EmailPreferencesCard: React.FC<{ userId: string; onAction: (action: ProfileAction) => void }> = ({
  userId,
  onAction,
}) => {
  const { data, isLoading, isError, isFetching, refetch } = useAdminUserEmailPreferences(userId);
  const hint = data ? resettableHint(data) : null;

  const action = data && (
    <Stack direction="row" alignItems="center" gap={0.75}>
      {hint && (
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }} data-testid="admin-email-prefs-reset-hint">
          {hint}
        </Typography>
      )}
      <AdminPermissionAction requirement="users:moderate">
        {permissionBlocked => (
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            disabled={permissionBlocked || !!hint}
            onClick={() => onAction('emailPreferences')}
            sx={{ minHeight: 30 }}
            data-testid="admin-email-prefs-reset-btn"
          >
            Reset email preferences
          </Button>
        )}
      </AdminPermissionAction>
    </Stack>
  );

  return (
    <SectionCard title="Email preferences" action={action} data-testid="user-profile-email-preferences-card">
      {isLoading && (
        <Stack gap={1} sx={{ gridColumn: '1 / -1' }} data-testid="user-profile-email-preferences-loading">
          <Skeleton variant="text" width="60%" />
          <Skeleton variant="text" width="90%" />
        </Stack>
      )}
      {isError && !data && (
        <div style={{ gridColumn: '1 / -1' }}>
          <ErrorState
            message="Email preferences could not be loaded."
            onRetry={() => void refetch()}
            retrying={isFetching}
          />
        </div>
      )}
      {data === null && <Fact label="Email">No email address</Fact>}
      {data && <PreferenceFacts view={data} />}
    </SectionCard>
  );
};
