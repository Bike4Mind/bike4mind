import { useState, useEffect } from 'react';
import { isAxiosError } from 'axios';
import { Box, Button, Card, Chip, CircularProgress, Divider, Sheet, Stack, Typography, Alert } from '@mui/joy';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ErrorIcon from '@mui/icons-material/Error';
import { EMAIL_CATEGORY_DESCRIPTIONS, EMAIL_CATEGORY_LABELS, EmailCategory } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { getServerErrorField } from '@client/app/utils/error';
import { EMAIL_UNSUBSCRIBE_PATH, getEmailLinkToken } from '@client/app/utils/emailLinkToken';

interface PreferencesData {
  email: string;
  preferences: {
    unsubscribedCategories: EmailCategory[];
    globalUnsubscribe: boolean;
  };
  categories: EmailCategory[];
  /** The category the email with this link was sent under; absent when its campaign is gone. */
  category?: EmailCategory;
}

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

export default function UnsubscribePage() {
  const [token] = useState(() => getEmailLinkToken(EMAIL_UNSUBSCRIBE_PATH));

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PreferencesData | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);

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

  const handleUnsubscribeCategory = async (category: EmailCategory) => {
    if (!token) return;
    setProcessing(true);
    setSuccessMessage(null);

    try {
      const response = await api.post('/api/email/unsubscribe', { category }, tokenHeader(token));
      setSuccessMessage(response.data.message);
      if (data) {
        setData({
          ...data,
          preferences: {
            ...data.preferences,
            unsubscribedCategories: [...data.preferences.unsubscribedCategories, category],
          },
        });
      }
    } catch (err) {
      setError(serverReason(err) || 'Failed to update preferences');
    } finally {
      setProcessing(false);
    }
  };

  const handleGlobalUnsubscribe = async () => {
    if (!token) return;
    setProcessing(true);
    setSuccessMessage(null);

    try {
      const response = await api.post('/api/email/unsubscribe', { globalUnsubscribe: true }, tokenHeader(token));
      setSuccessMessage(response.data.message);
      if (data) {
        setData({
          ...data,
          preferences: {
            ...data.preferences,
            globalUnsubscribe: true,
          },
        });
      }
    } catch (err) {
      setError(serverReason(err) || 'Failed to update preferences');
    } finally {
      setProcessing(false);
    }
  };

  if (loading) {
    return (
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          minHeight: '100vh',
          bgcolor: 'background.surface',
        }}
      >
        <CircularProgress />
      </Box>
    );
  }

  if (error && !data) {
    return (
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          minHeight: '100vh',
          bgcolor: 'background.surface',
          p: 2,
        }}
      >
        <Card sx={{ maxWidth: 500, width: '100%', textAlign: 'center', p: 4 }}>
          <ErrorIcon color="error" sx={{ fontSize: 48, mb: 2 }} />
          <Typography level="h4" sx={{ mb: 2 }}>
            Unable to Load Preferences
          </Typography>
          <Typography level="body-md" sx={{ color: 'neutral.600' }}>
            {error}
          </Typography>
        </Card>
      </Box>
    );
  }

  if (data?.preferences.globalUnsubscribe) {
    return (
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          minHeight: '100vh',
          bgcolor: 'background.surface',
          p: 2,
        }}
      >
        <Card sx={{ maxWidth: 500, width: '100%', textAlign: 'center', p: 4 }}>
          <CheckCircleIcon color="success" sx={{ fontSize: 48, mb: 2 }} />
          <Typography level="h4" sx={{ mb: 2 }}>
            You&apos;re Unsubscribed
          </Typography>
          <Typography level="body-md" sx={{ color: 'neutral.600' }}>
            {data.email} has been unsubscribed from every email category.
          </Typography>
          <Typography level="body-sm" sx={{ color: 'neutral.500', mt: 2 }}>
            {EMAIL_CATEGORY_LABELS[EmailCategory.TRANSACTIONAL]} about your account still arrive.
          </Typography>
        </Card>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        minHeight: '100vh',
        bgcolor: 'background.surface',
        p: 2,
      }}
    >
      <Card sx={{ maxWidth: 600, width: '100%', p: 4 }}>
        <Typography level="h3" sx={{ mb: 1 }}>
          Email Preferences
        </Typography>
        <Typography level="body-md" sx={{ color: 'neutral.600', mb: 3 }}>
          Manage email subscriptions for <strong>{data?.email}</strong>
        </Typography>

        {successMessage && (
          <Alert color="success" sx={{ mb: 3 }} startDecorator={<CheckCircleIcon />}>
            {successMessage}
          </Alert>
        )}

        {error && (
          <Alert color="danger" sx={{ mb: 3 }} startDecorator={<ErrorIcon />}>
            {error}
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
                    sx={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      p: 2,
                      bgcolor: isUnsubscribed ? 'neutral.50' : 'transparent',
                    }}
                  >
                    <Box>
                      <Typography
                        level="title-sm"
                        // A div, not the default p: the chip renders a div, which a p cannot hold.
                        component="div"
                        endDecorator={
                          category === data.category ? (
                            <Chip size="sm" variant="soft" color="primary" data-testid="unsubscribe-this-email-chip">
                              This email
                            </Chip>
                          ) : undefined
                        }
                      >
                        {EMAIL_CATEGORY_LABELS[category]}
                      </Typography>
                      <Typography level="body-xs" sx={{ color: 'neutral.500' }}>
                        {EMAIL_CATEGORY_DESCRIPTIONS[category]}
                      </Typography>
                    </Box>
                    {isUnsubscribed ? (
                      <Typography level="body-sm" sx={{ color: 'neutral.500' }}>
                        Unsubscribed
                      </Typography>
                    ) : (
                      <Button
                        size="sm"
                        variant="soft"
                        color="neutral"
                        onClick={() => handleUnsubscribeCategory(category)}
                        loading={processing}
                        data-testid={`unsubscribe-${category}`}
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
          <Typography level="body-sm" sx={{ color: 'neutral.600', mb: 2 }}>
            Want to stop all of these emails?
          </Typography>
          <Button
            variant="outlined"
            color="danger"
            onClick={handleGlobalUnsubscribe}
            loading={processing}
            data-testid="global-unsubscribe"
          >
            Unsubscribe from All
          </Button>
        </Box>

        <Typography level="body-xs" sx={{ color: 'neutral.500', mt: 3, textAlign: 'center' }}>
          {EMAIL_CATEGORY_LABELS[EmailCategory.TRANSACTIONAL]} (
          {EMAIL_CATEGORY_DESCRIPTIONS[EmailCategory.TRANSACTIONAL].toLowerCase()}) are always sent.
        </Typography>
      </Card>
    </Box>
  );
}
