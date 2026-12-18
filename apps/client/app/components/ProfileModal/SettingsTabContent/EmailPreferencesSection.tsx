import { Box, CircularProgress, Switch, Typography } from '@mui/joy';
import { EMAIL_CATEGORY_DESCRIPTIONS, EMAIL_CATEGORY_LABELS } from '@bike4mind/common';
import SectionContainer from '@client/app/components/ProfileModal/SectionContainer';
import { cardSurfaceSx } from '@client/app/components/ProfileModal/settingsStyles';
import { useEmailPreferences, useUpdateEmailPreferences } from '@client/app/hooks/data/emailPreferences';
import { useAccessToken } from '@client/app/hooks/useAccessToken';

interface PreferenceRowProps {
  title: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  testId: string;
  onChange: (checked: boolean) => void;
}

const PreferenceRow = ({ title, description, checked, disabled, testId, onChange }: PreferenceRowProps) => (
  <Box
    sx={theme => ({
      ...cardSurfaceSx(theme),
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: '12px',
    })}
  >
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Typography level="title-md" sx={{ fontSize: '16px', fontWeight: 500 }}>
        {title}
      </Typography>
      <Typography level="body-sm" sx={{ mt: 0.5 }}>
        {description}
      </Typography>
    </Box>
    <Switch
      checked={checked}
      disabled={disabled}
      onChange={e => onChange(e.target.checked)}
      slotProps={{ input: { 'aria-label': title, 'data-testid': testId } as Record<string, string> }}
    />
  </Box>
);

/** The user's own product and marketing email opt-outs. A switch that is on means "send me this". */
const EmailPreferencesSection = () => {
  const impersonating = useAccessToken(s => s.impersonating);
  const preferences = useEmailPreferences();
  const update = useUpdateEmailPreferences();

  if (impersonating) return null;

  const prefs = preferences.data;

  return (
    <SectionContainer
      title="Email preferences"
      subtitle="Choose which product and marketing email you get. Account and security email is always sent."
    >
      {preferences.isPending ? (
        <CircularProgress size="sm" data-testid="email-preferences-loading" />
      ) : preferences.isError || !prefs ? (
        <Typography level="body-sm" color="danger" data-testid="email-preferences-error">
          Could not load your email preferences.
        </Typography>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: '12px' }} data-testid="email-preferences-list">
          <PreferenceRow
            title="Receive product and marketing email"
            description="Turn off to stop every category below."
            checked={!prefs.globalUnsubscribe}
            disabled={prefs.suppressed || update.isPending}
            testId="email-preferences-global-switch"
            onChange={checked => update.mutate({ globalUnsubscribe: !checked })}
          />
          {prefs.suppressed && (
            <Typography level="body-sm" color="warning" data-testid="email-preferences-suppressed-note">
              Email to your address is paused because earlier messages bounced or were marked as spam. Contact support
              to turn it back on.
            </Typography>
          )}
          {prefs.categories.map(category => (
            <PreferenceRow
              key={category}
              title={EMAIL_CATEGORY_LABELS[category]}
              description={EMAIL_CATEGORY_DESCRIPTIONS[category]}
              checked={!prefs.unsubscribedCategories.includes(category)}
              disabled={prefs.globalUnsubscribe || update.isPending}
              testId={`email-preferences-category-${category}-switch`}
              onChange={checked => update.mutate({ category, subscribed: checked })}
            />
          ))}
        </Box>
      )}
    </SectionContainer>
  );
};

export default EmailPreferencesSection;
