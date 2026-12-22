import { Alert, Box, Button, CircularProgress, Switch, Typography } from '@mui/joy';
import { EMAIL_CATEGORY_DESCRIPTIONS, EMAIL_CATEGORY_LABELS, EmailCategory } from '@bike4mind/common';
import { withSupportContact } from '@bike4mind/server-utils/app/utils/loginErrorMessages';
import SectionContainer from '@client/app/components/ProfileModal/SectionContainer';
import { cardSurfaceSx, mutedTextColor } from '@client/app/components/ProfileModal/settingsStyles';
import { useEmailPreferences, useUpdateEmailPreferences } from '@client/app/hooks/data/emailPreferences';
import { usePublicConfig } from '@client/app/hooks/data/settings';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { useUser } from '@client/app/contexts/UserContext';

/** Same order as the unsubscribe page (apps/client/app/routes/email/unsubscribe.tsx). */
const CAMPAIGN_CATEGORIES = [
  EmailCategory.PRODUCT_UPDATE,
  EmailCategory.MARKETING,
  EmailCategory.NEWSLETTER,
  EmailCategory.ANNOUNCEMENT,
] as const;

type RowProps = {
  category: EmailCategory;
  checked: boolean;
  disabled: boolean;
  onChange?: (checked: boolean) => void;
  caption?: string;
};

const PreferenceRow = ({ category, checked, disabled, onChange, caption }: RowProps) => (
  <Box
    data-testid={`settings-email-pref-row-${category}`}
    sx={theme => ({
      ...cardSurfaceSx(theme),
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 1.5,
    })}
  >
    <Box sx={{ flex: 1, minWidth: 0, opacity: disabled && !caption ? 0.6 : 1 }}>
      <Typography level="title-sm">{EMAIL_CATEGORY_LABELS[category]}</Typography>
      <Typography level="body-xs" sx={theme => ({ color: mutedTextColor(theme) })}>
        {EMAIL_CATEGORY_DESCRIPTIONS[category]}
      </Typography>
    </Box>
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0 }}>
      {caption && (
        <Typography level="body-xs" sx={theme => ({ color: mutedTextColor(theme) })}>
          {caption}
        </Typography>
      )}
      <Switch
        checked={checked}
        disabled={disabled}
        onChange={event => onChange?.(event.target.checked)}
        slotProps={{ input: { 'aria-label': `${EMAIL_CATEGORY_LABELS[category]} emails` } }}
        data-testid={`settings-email-pref-${category}`}
      />
    </Box>
  </Box>
);

/**
 * The signed-in user's campaign email categories, each a switch that saves at once. Account emails show
 * as always on. A suppressed address (bounce or complaint) is read-only here. An unverified address asks to be
 * verified first, since the API refuses it (pages/api/email/preferences.ts). Hidden while impersonating:
 * admins use the user profile's Email preferences card instead.
 */
const EmailPreferencesSection = () => {
  const impersonating = useAccessToken(s => s.impersonating);
  const emailVerified = useUser(s => s.currentUser?.emailVerified === true);
  const preferences = useEmailPreferences(!impersonating && emailVerified);
  const update = useUpdateEmailPreferences();
  const { data: publicConfig } = usePublicConfig();

  if (impersonating) return null;

  const prefs = preferences.data;
  const suppression = prefs?.suppression;
  const locked = Boolean(prefs?.globalUnsubscribe || suppression);

  return (
    <SectionContainer
      title="Email preferences"
      subtitle={
        prefs ? `Choose which emails Bike4Mind sends to ${prefs.email}.` : 'Choose which emails Bike4Mind sends you.'
      }
    >
      {!emailVerified ? (
        <Typography level="body-sm" data-testid="settings-email-prefs-unverified">
          Verify your email to manage email preferences.
        </Typography>
      ) : preferences.isPending ? (
        <CircularProgress size="sm" data-testid="settings-email-prefs-loading" />
      ) : preferences.isError || !prefs ? (
        <Typography level="body-sm" color="danger" data-testid="settings-email-prefs-error">
          Could not load your email preferences.
        </Typography>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }} data-testid="settings-email-prefs-list">
          {suppression ? (
            <Alert variant="soft" color="neutral" data-testid="settings-email-prefs-suppressed">
              {withSupportContact(
                `We stopped sending to this address because ${
                  suppression.reason === 'complaint' ? 'a message was reported as spam' : 'a message bounced'
                }. To get emails again, contact support.`,
                publicConfig?.supportEmail
              )}
            </Alert>
          ) : (
            prefs.globalUnsubscribe && (
              <Alert
                variant="soft"
                color="warning"
                data-testid="settings-email-prefs-global"
                sx={{ flexWrap: 'wrap', gap: 1 }}
                endDecorator={
                  <Button
                    size="sm"
                    variant="outlined"
                    color="primary"
                    loading={update.isPending && Boolean(update.variables && 'globalUnsubscribe' in update.variables)}
                    onClick={() => update.mutate({ globalUnsubscribe: false })}
                    data-testid="settings-email-prefs-resubscribe-btn"
                  >
                    Turn emails back on
                  </Button>
                }
              >
                You unsubscribed from all emails.
              </Alert>
            )
          )}

          {CAMPAIGN_CATEGORIES.map(category => (
            <PreferenceRow
              key={category}
              category={category}
              checked={!prefs.unsubscribedCategories.includes(category)}
              disabled={locked}
              onChange={subscribed => update.mutate({ category, subscribed })}
            />
          ))}
          <PreferenceRow category={EmailCategory.TRANSACTIONAL} checked disabled caption="Always on" />
        </Box>
      )}
    </SectionContainer>
  );
};

export default EmailPreferencesSection;
