import { useEffect, useState } from 'react';
import { Alert, Box, Button, Card, CircularProgress, Link, Stack, Typography } from '@mui/joy';
import { api } from '@client/app/contexts/ApiContext';
import { EMAIL_LAKE_DIGEST_UNSUBSCRIBE_PATH, getEmailLinkToken } from '@client/app/utils/emailLinkToken';

const PREFERENCES_URL = '/api/email/lake-digest/preferences';
const UNSUBSCRIBE_URL = '/api/email/lake-digest/unsubscribe';
const SETTINGS_URL = '/profile?tab=settings';

interface Preferences {
  linkScope: 'lake' | 'all';
  linkLakeId: string | null;
  globallyUnsubscribed: boolean;
  subscriptions: { dataLakeId: string; name: string | null }[];
}

type Load = { state: 'loading' } | { state: 'invalid' } | { state: 'failed' } | { state: 'ready'; prefs: Preferences };

const lakeLabel = (name: string | null) => name ?? 'A lake that is archived or no longer available to you';

/** Lists on open and only turns digests off; a mail scanner that opens the link changes nothing. */
export default function LakeDigestUnsubscribePage() {
  const [token] = useState(() => getEmailLinkToken(EMAIL_LAKE_DIGEST_UNSUBSCRIBE_PATH));
  const [load, setLoad] = useState<Load>({ state: token ? 'loading' : 'invalid' });
  const [stopped, setStopped] = useState<ReadonlySet<string>>(new Set());
  const [working, setWorking] = useState<string | null>(null);
  const [stopFailed, setStopFailed] = useState(false);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api
      .post<Preferences>(PREFERENCES_URL, { token })
      .then(res => !cancelled && setLoad({ state: 'ready', prefs: res.data }))
      .catch(error => {
        if (cancelled) return;
        const invalid = (error as { response?: { status?: number } }).response?.status === 400;
        setLoad({ state: invalid ? 'invalid' : 'failed' });
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const stop = async (target: { lakeId: string } | { all: true }) => {
    if (!token || load.state !== 'ready') return;
    const key = 'all' in target ? 'all' : target.lakeId;
    setWorking(key);
    setStopFailed(false);
    try {
      await api.post(UNSUBSCRIBE_URL, { token, ...target });
      setStopped(prev =>
        'all' in target ? new Set(load.prefs.subscriptions.map(s => s.dataLakeId)) : new Set(prev).add(target.lakeId)
      );
    } catch {
      setStopFailed(true);
    } finally {
      setWorking(null);
    }
  };

  const links = (
    <Stack direction="row" spacing={2} sx={{ justifyContent: 'center', mt: 2 }}>
      <Link href={SETTINGS_URL} data-testid="lake-digest-unsub-settings-link">
        Manage in account settings
      </Link>
      <Link href="/" data-testid="lake-digest-unsub-open-link">
        Open Bike4Mind
      </Link>
    </Stack>
  );

  let body: React.ReactNode;
  if (load.state === 'loading') {
    body = <CircularProgress data-testid="lake-digest-unsub-loading" sx={{ alignSelf: 'center' }} />;
  } else if (load.state === 'invalid') {
    body = (
      <Typography data-testid="lake-digest-unsub-message">
        {token ? 'This link is not valid.' : 'Open the link from your email again.'}
      </Typography>
    );
  } else if (load.state === 'failed') {
    body = (
      <Typography data-testid="lake-digest-unsub-message">Something went wrong. Please try again later.</Typography>
    );
  } else {
    const { prefs } = load;
    const ordered =
      prefs.linkScope === 'lake'
        ? [...prefs.subscriptions].sort(
            (a, b) => Number(b.dataLakeId === prefs.linkLakeId) - Number(a.dataLakeId === prefs.linkLakeId)
          )
        : prefs.subscriptions;
    const linkLake = prefs.linkScope === 'lake' ? ordered.find(s => s.dataLakeId === prefs.linkLakeId) : undefined;
    const linkLakeOff = prefs.linkScope === 'lake' && !linkLake;
    const allStopped = ordered.length > 0 && ordered.every(s => stopped.has(s.dataLakeId));
    const anyStopped = stopped.size > 0;

    body = (
      <Stack spacing={2} sx={{ textAlign: 'left' }}>
        {prefs.globallyUnsubscribed && (
          <Alert color="neutral" data-testid="lake-digest-unsub-global-note">
            This address is unsubscribed from all email, so no lake digest is sent to it anyway.
          </Alert>
        )}
        {linkLakeOff && (
          <Typography data-testid="lake-digest-link-lake-off">The digest for that lake is already off.</Typography>
        )}
        {ordered.length === 0 ? (
          !linkLakeOff && (
            <Typography data-testid="lake-digest-unsub-empty">You are not subscribed to any lake digests.</Typography>
          )
        ) : (
          <>
            {linkLake && !stopped.has(linkLake.dataLakeId) && (
              <Button
                onClick={() => stop({ lakeId: linkLake.dataLakeId })}
                loading={working === linkLake.dataLakeId}
                data-testid="lake-digest-unsub-link-lake-btn"
              >
                Stop emails for {lakeLabel(linkLake.name)}
              </Button>
            )}
            {prefs.linkScope === 'all' && !allStopped && (
              <Button
                onClick={() => stop({ all: true })}
                loading={working === 'all'}
                data-testid="lake-digest-unsub-all-btn"
              >
                Stop all lake digests
              </Button>
            )}
            <Stack spacing={1} data-testid="lake-digest-unsub-list">
              {ordered
                .filter(
                  sub => !(linkLake && sub.dataLakeId === linkLake.dataLakeId && !stopped.has(linkLake.dataLakeId))
                )
                .map(sub => (
                  <Box
                    key={sub.dataLakeId}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      columnGap: 2,
                      rowGap: 0.5,
                    }}
                    data-testid={`lake-digest-unsub-row-${sub.dataLakeId}`}
                  >
                    <Typography sx={{ flex: '1 1 8rem', minWidth: 0, overflowWrap: 'anywhere' }}>
                      {lakeLabel(sub.name)}
                    </Typography>
                    {stopped.has(sub.dataLakeId) ? (
                      <Stack
                        direction="row"
                        spacing={1}
                        sx={{ alignItems: 'center', flexShrink: 0, whiteSpace: 'nowrap' }}
                      >
                        <Typography level="body-sm" data-testid={`lake-digest-unsub-stopped-${sub.dataLakeId}`}>
                          Stopped
                        </Typography>
                        {sub.name !== null && (
                          <Link
                            level="body-sm"
                            href={`/lakes/${sub.dataLakeId}?digest=on`}
                            data-testid={`lake-digest-unsub-reenable-${sub.dataLakeId}-link`}
                          >
                            Turn back on
                          </Link>
                        )}
                      </Stack>
                    ) : (
                      <Button
                        size="sm"
                        variant="outlined"
                        sx={{ flexShrink: 0, whiteSpace: 'nowrap' }}
                        onClick={() => stop({ lakeId: sub.dataLakeId })}
                        loading={working === sub.dataLakeId}
                        data-testid={`lake-digest-unsub-stop-${sub.dataLakeId}-btn`}
                      >
                        Stop
                      </Button>
                    )}
                  </Box>
                ))}
            </Stack>
            {prefs.linkScope === 'lake' && ordered.length > 1 && !allStopped && (
              <Button
                variant="plain"
                size="sm"
                onClick={() => stop({ all: true })}
                loading={working === 'all'}
                data-testid="lake-digest-unsub-all-btn"
              >
                Stop all lake digests
              </Button>
            )}
          </>
        )}
        {stopFailed && (
          <Typography color="danger" level="body-sm" data-testid="lake-digest-unsub-error">
            That did not work. Please try again.
          </Typography>
        )}
        {anyStopped && (
          <Typography level="body-sm" data-testid="lake-digest-unsub-undo-note">
            Changed your mind? Turn back on opens the lake and asks before switching the digest on.
          </Typography>
        )}
      </Stack>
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
      <Card sx={{ maxWidth: 500, width: '100%', p: 4 }}>
        <Typography level="h4" sx={{ mb: 2, textAlign: 'center' }} data-testid="lake-digest-unsub-title">
          Lake digest emails
        </Typography>
        {body}
        {links}
      </Card>
    </Box>
  );
}
