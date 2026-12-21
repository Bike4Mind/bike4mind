import { forwardRef, useState, useEffect } from 'react';
import type { ComponentPropsWithoutRef } from 'react';
import { isAxiosError } from 'axios';
import { createLink } from '@tanstack/react-router';
import { Box, Button, Card, Chip, CircularProgress, Divider, Sheet, Stack, Typography, Alert } from '@mui/joy';
import type { ButtonProps } from '@mui/joy/Button';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ErrorIcon from '@mui/icons-material/Error';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import {
  EMAIL_CATEGORY_DESCRIPTIONS,
  EMAIL_CATEGORY_LABELS,
  EmailCategory,
  type EmailPreferencesView,
} from '@bike4mind/common';
import { withSupportContact } from '@bike4mind/server-utils/app/utils/loginErrorMessages';
import { usePublicConfig } from '@client/app/hooks/data/settings';
import { api } from '@client/app/contexts/ApiContext';
import { getServerErrorField } from '@client/app/utils/error';
import { EMAIL_UNSUBSCRIBE_PATH, getEmailLinkToken } from '@client/app/utils/emailLinkToken';

interface PreferencesData {
  email: string;
  preferences: EmailPreferencesView;
  categories: EmailCategory[];
  /** The category the email with this link was sent under; absent when its campaign is gone. */
  category?: EmailCategory;
  /** False when this link's email predates the latest unsubscribe made elsewhere: it can still unsubscribe. */
  canResubscribe: boolean;
}

// Joy's polymorphic `component` prop can't infer Tanstack's generic Link type, so the router-aware
// component is built through createLink instead, wrapping a Button that always renders as an anchor.
const SettingsAnchor = forwardRef<
  HTMLAnchorElement,
  ComponentPropsWithoutRef<'a'> & Pick<ButtonProps, 'size' | 'variant' | 'color'>
>(({ size, variant, color, ...anchorProps }, ref) => (
  <Button component="a" ref={ref} size={size} variant={variant} color={color} {...anchorProps} />
));
SettingsAnchor.displayName = 'SettingsAnchor';

const RouterSettingsButton = createLink(SettingsAnchor);

/** Links to the General sub-tab of Settings, where email preferences live. Real link semantics, not onClick. */
const OpenSettingsButton = ({ size, variant, color }: Pick<ButtonProps, 'size' | 'variant' | 'color'>) => (
  <RouterSettingsButton
    to="/profile"
    search={{ tab: 'settings' }}
    size={size}
    variant={variant}
    color={color}
    data-testid="stale-link-settings"
  >
    Open Settings
  </RouterSettingsButton>
);

/** The email's own category first, so the list opens on what the reader came to stop; the rest keep their order. */
const listedCategories = (data: PreferencesData) =>
  data.categories
    .filter(category => category !== EmailCategory.TRANSACTIONAL)
    .sort((a, b) => Number(b === data.category) - Number(a === data.category));

/** The link's token goes to the API in a header (pages/api/email/unsubscribe.ts), never the API URL. */
const tokenHeader = (token: string) => ({ headers: { 'x-unsubscribe-token': token } });

/** The API's reason for a 4xx. A 5xx, or a response with no status, gives undefined so the caller's fallback shows. */
const serverReason = (err: unknown) =>
  isAxiosError(err) && (err.response?.status ?? 500) < 500 ? getServerErrorField(err) : undefined;

/** Which control is waiting on the API: a category, or the page-wide unsubscribe / re-subscribe. */
type Pending = EmailCategory | 'global' | null;

const SUPPORT_LINE = 'To get emails again, contact support.';

const suppressionCause = (reason: 'bounce' | 'complaint' | undefined) =>
  reason === 'complaint' ? 'a message was reported as spam' : 'a message bounced';

const pageSx = {
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'center',
  minHeight: '100vh',
  bgcolor: 'background.surface',
  p: 2,
} as const;

export default function UnsubscribePage() {
  const [token] = useState(() => getEmailLinkToken(EMAIL_UNSUBSCRIBE_PATH));
  const { data: publicConfig } = usePublicConfig();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PreferencesData | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);

  useEffect(() => {
    if (!token) {
      setError('No unsubscribe token provided. Please use the link from your email.');
      setLoading(false);
      return;
    }

    const fetchPreferences = async () => {
      try {
        const response = await api.get('/api/email/unsubscribe', tokenHeader(token));
        setData(response.data);
      } catch (err) {
        setError(serverReason(err) || 'Failed to load preferences. The link may be invalid or expired.');
      } finally {
        setLoading(false);
      }
    };

    fetchPreferences();
  }, [token]);

  /**
   * Posts one change and, on success, applies `update` to the page's copy of the preferences.
   * `marksLatestUnsubscribe` is set by the unsubscribe actions (never the re-subscribe ones): this
   * link now made the latest unsubscribe, so it may resubscribe too, without waiting on a reload.
   */
  const submit = async (
    target: Exclude<Pending, null>,
    body: Record<string, unknown>,
    fallbackError: string,
    update: (preferences: EmailPreferencesView) => EmailPreferencesView,
    marksLatestUnsubscribe = false
  ) => {
    if (!token || !data) return;
    setPending(target);
    setSuccessMessage(null);
    setError(null);
    try {
      const response = await api.post('/api/email/unsubscribe', body, tokenHeader(token));
      setSuccessMessage(response.data.message);
      setData(
        current =>
          current && {
            ...current,
            preferences: update(current.preferences),
            ...(marksLatestUnsubscribe && { canResubscribe: true }),
          }
      );
    } catch (err) {
      setError(serverReason(err) || fallbackError);
    } finally {
      setPending(null);
    }
  };

  const handleUnsubscribeCategory = (category: EmailCategory) =>
    submit(
      category,
      { category },
      'Failed to update preferences',
      preferences => ({
        ...preferences,
        unsubscribedCategories: [...preferences.unsubscribedCategories, category],
      }),
      true
    );

  const handleResubscribeCategory = (category: EmailCategory) =>
    submit(
      category,
      { category, action: 'resubscribe' },
      `Could not re-subscribe you to ${EMAIL_CATEGORY_LABELS[category]}. Try again.`,
      preferences => ({
        ...preferences,
        unsubscribedCategories: preferences.unsubscribedCategories.filter(item => item !== category),
      })
    );

  const handleGlobalUnsubscribe = () =>
    submit(
      'global',
      { globalUnsubscribe: true },
      'Failed to update preferences',
      preferences => ({
        ...preferences,
        globalUnsubscribe: true,
      }),
      true
    );

  const handleGlobalResubscribe = () =>
    submit('global', { globalUnsubscribe: false }, 'Could not re-subscribe you. Try again.', preferences => ({
      ...preferences,
      globalUnsubscribe: false,
    }));

  if (loading) {
    return (
      <Box sx={pageSx}>
        <CircularProgress />
      </Box>
    );
  }

  if (error && !data) {
    return (
      <Box sx={pageSx}>
        <Card sx={{ maxWidth: 500, width: '100%', textAlign: 'center', p: 4 }}>
          <ErrorIcon color="error" sx={{ fontSize: 48, mb: 2 }} />
          <Typography level="h4" sx={{ mb: 2 }}>
            Unable to Load Preferences
          </Typography>
          <Typography level="body-md" sx={{ color: 'text.secondary' }}>
            {error}
          </Typography>
        </Card>
      </Box>
    );
  }

  const suppression = data?.preferences.suppression;
  if (data && suppression) {
    return (
      <Box sx={pageSx}>
        <Card
          sx={{ maxWidth: 500, width: '100%', textAlign: 'center', p: 4 }}
          data-testid="unsubscribe-suppressed-card"
        >
          <Typography level="h4" sx={{ mb: 2 }}>
            Emails to this address are stopped
          </Typography>
          <Typography level="body-md" sx={{ color: 'text.secondary' }}>
            We stopped sending to {data.email} because {suppressionCause(suppression.reason)}.
          </Typography>
          <Typography level="body-sm" sx={{ color: 'text.tertiary', mt: 2 }}>
            {withSupportContact(SUPPORT_LINE, publicConfig?.supportEmail)}
          </Typography>
        </Card>
      </Box>
    );
  }

  if (data?.preferences.globalUnsubscribe) {
    return (
      <Box sx={pageSx}>
        <Card sx={{ maxWidth: 500, width: '100%', textAlign: 'center', p: 4 }}>
          <CheckCircleIcon color="success" sx={{ fontSize: 48, mb: 2 }} />
          <Typography level="h4" sx={{ mb: 2 }}>
            You&apos;re Unsubscribed
          </Typography>
          <Typography level="body-md" sx={{ color: 'text.secondary' }}>
            {data.email} has been unsubscribed from every email category.
          </Typography>
          <Typography level="body-sm" sx={{ color: 'text.tertiary', mt: 2 }}>
            {EMAIL_CATEGORY_LABELS[EmailCategory.TRANSACTIONAL]} about your account still arrive.
          </Typography>
          <Divider sx={{ my: 3 }} />
          {error && (
            <Alert color="danger" role="alert" sx={{ mb: 2, textAlign: 'left' }} startDecorator={<ErrorIcon />}>
              {error}
            </Alert>
          )}
          {data.canResubscribe ? (
            <>
              <Typography level="body-sm" sx={{ color: 'text.secondary', mb: 1.5 }}>
                Unsubscribed by mistake?
              </Typography>
              <Button
                variant="outlined"
                color="primary"
                onClick={handleGlobalResubscribe}
                loading={pending === 'global'}
                data-testid="global-resubscribe"
              >
                Re-subscribe
              </Button>
            </>
          ) : (
            <Stack spacing={1.5} alignItems="center" data-testid="unsubscribe-stale-link-block">
              <Typography level="body-sm" sx={{ color: 'text.secondary' }}>
                This link is from an older email, so it can&apos;t turn emails back on.
              </Typography>
              <OpenSettingsButton variant="outlined" color="primary" />
              <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                Or use the unsubscribe link in a newer email from us.
              </Typography>
            </Stack>
          )}
        </Card>
      </Box>
    );
  }

  return (
    <Box sx={pageSx}>
      <Card sx={{ maxWidth: 600, width: '100%', p: 4 }}>
        <Typography level="h3" sx={{ mb: 1 }}>
          Email Preferences
        </Typography>
        <Typography level="body-md" sx={{ color: 'text.secondary', mb: 3 }}>
          Manage email subscriptions for <strong>{data?.email}</strong>
        </Typography>

        {successMessage && (
          <Alert color="success" role="status" sx={{ mb: 3 }} startDecorator={<CheckCircleIcon />}>
            {successMessage}
          </Alert>
        )}

        {error && (
          <Alert color="danger" role="alert" sx={{ mb: 3 }} startDecorator={<ErrorIcon />}>
            {error}
          </Alert>
        )}

        {data && !data.canResubscribe && data.preferences.unsubscribedCategories.length > 0 && (
          <Alert
            data-testid="unsubscribe-stale-link-notice"
            role="status"
            variant="soft"
            color="neutral"
            startDecorator={<InfoOutlinedIcon />}
            endDecorator={<OpenSettingsButton size="sm" variant="outlined" color="neutral" />}
            sx={{ mb: 3 }}
          >
            This link is from an older email, so it can only unsubscribe. To get emails back, open Settings or use a
            newer email.
          </Alert>
        )}

        <Typography level="title-md" sx={{ mb: 2 }}>
          Email Categories
        </Typography>

        <Sheet variant="outlined" sx={{ borderRadius: 'md', overflow: 'hidden' }}>
          <Stack divider={<Divider />}>
            {data &&
              listedCategories(data).map(category => {
                const isUnsubscribed = data.preferences.unsubscribedCategories.includes(category);
                return (
                  <Box
                    key={category}
                    data-testid={`unsubscribe-row-${category}`}
                    sx={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 1.5,
                      p: 2,
                      bgcolor: isUnsubscribed ? 'background.level1' : 'transparent',
                    }}
                  >
                    <Box sx={{ minWidth: 0 }}>
                      <Typography
                        level="title-sm"
                        // A div, not the default p: the chips render a div, which a p cannot hold.
                        component="div"
                        sx={{ color: isUnsubscribed ? 'text.secondary' : 'text.primary', flexWrap: 'wrap', gap: 1 }}
                        endDecorator={
                          <>
                            {category === data.category && (
                              <Chip size="sm" variant="soft" color="primary" data-testid="unsubscribe-this-email-chip">
                                This email
                              </Chip>
                            )}
                            {isUnsubscribed && (
                              <Chip
                                size="sm"
                                variant="outlined"
                                color="neutral"
                                data-testid={`unsubscribed-chip-${category}`}
                              >
                                Unsubscribed
                              </Chip>
                            )}
                          </>
                        }
                      >
                        {EMAIL_CATEGORY_LABELS[category]}
                      </Typography>
                      <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                        {EMAIL_CATEGORY_DESCRIPTIONS[category]}
                      </Typography>
                    </Box>

                    {isUnsubscribed ? (
                      data.canResubscribe && (
                        <Button
                          size="sm"
                          variant="outlined"
                          color="primary"
                          onClick={() => handleResubscribeCategory(category)}
                          loading={pending === category}
                          disabled={pending !== null && pending !== category}
                          data-testid={`resubscribe-${category}`}
                          sx={{ flexShrink: 0 }}
                        >
                          Re-subscribe
                        </Button>
                      )
                    ) : (
                      <Button
                        size="sm"
                        variant="soft"
                        color="neutral"
                        onClick={() => handleUnsubscribeCategory(category)}
                        loading={pending === category}
                        disabled={pending !== null && pending !== category}
                        data-testid={`unsubscribe-${category}`}
                        sx={{ flexShrink: 0 }}
                      >
                        Unsubscribe
                      </Button>
                    )}
                  </Box>
                );
              })}
          </Stack>
        </Sheet>

        <Divider sx={{ my: 3 }} />

        <Box sx={{ textAlign: 'center' }}>
          <Typography level="body-sm" sx={{ color: 'text.secondary', mb: 2 }}>
            Want to stop all of these emails?
          </Typography>
          <Button
            variant="outlined"
            color="danger"
            onClick={handleGlobalUnsubscribe}
            loading={pending === 'global'}
            disabled={pending !== null && pending !== 'global'}
            data-testid="global-unsubscribe"
          >
            Unsubscribe from All
          </Button>
        </Box>

        <Typography level="body-xs" sx={{ color: 'text.tertiary', mt: 3, textAlign: 'center' }}>
          {EMAIL_CATEGORY_LABELS[EmailCategory.TRANSACTIONAL]} (
          {EMAIL_CATEGORY_DESCRIPTIONS[EmailCategory.TRANSACTIONAL].toLowerCase()}) are always sent.
        </Typography>
      </Card>
    </Box>
  );
}
