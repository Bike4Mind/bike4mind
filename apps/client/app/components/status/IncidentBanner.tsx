import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, IconButton, Link, Stack, Typography } from '@mui/joy';
import CloseRounded from '@mui/icons-material/CloseRounded';
import type { MergedIncident } from '@bike4mind/common/status';
import { isPublicStatusPath } from '@bike4mind/common/status';
import { useStatusData } from '@bike4mind/status-ui/data';
import { useUser } from '@client/app/contexts/UserContext';
import { usePathnameSource, type PathnameSource } from '@client/app/hooks/usePathnameSource';
import { statusDataSource, statusPageUrl } from './statusData';

const DISMISSED_KEY = 'status-incident-banner-dismissed';

const IMPACT_RANK = { none: 0, minor: 1, major: 2, critical: 3 } as const;

const COLOR = { none: 'neutral', minor: 'warning', major: 'danger', critical: 'danger' } as const;

/** A dismissal covers one incident at one status, so a later status change shows it again. */
const dismissKey = (incident: MergedIncident) => `${incident.id}:${incident.status}`;

function readDismissed(storageKey: string): Set<string> {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeDismissed(storageKey: string, keys: Set<string>) {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify([...keys]));
  } catch {
    // Storage can be unavailable (private mode, quota); the dismissal then lasts for this render tree only.
  }
}

/** The polling half, mounted only for signed-in users off the status pages so nobody else fetches. */
function ActiveIncidentBanner({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const { merged } = useStatusData(statusDataSource());
  const storageKey = `${DISMISSED_KEY}:${userId}`;
  const [dismissed, setDismissed] = useState(() => readDismissed(storageKey));

  const active = merged.incidents.filter(
    incident => incident.active && incident.kind === 'incident' && !dismissed.has(dismissKey(incident))
  );
  if (merged.mode === 'unavailable' || active.length === 0) return null;

  // The most severe incident leads; ties go to the most recently updated (the merged list order).
  const lead = active.reduce((best, incident) =>
    IMPACT_RANK[incident.impact] > IMPACT_RANK[best.impact] ? incident : best
  );
  const href = statusPageUrl();
  const incidentHref = `${href}/incidents/${lead.id}`;
  const dismiss = () => {
    const next = new Set(dismissed);
    for (const incident of active) next.add(dismissKey(incident));
    writeDismissed(storageKey, next);
    setDismissed(next);
  };

  return (
    <Alert
      role="status"
      aria-label={t('status_incident.label')}
      data-testid="status-incident-banner"
      color={COLOR[lead.impact]}
      sx={{ borderRadius: 0, flexShrink: 0, py: 0.75 }}
      endDecorator={
        <IconButton
          size="sm"
          variant="plain"
          color={COLOR[lead.impact]}
          aria-label={t('status_incident.dismiss')}
          data-testid="status-incident-banner-dismiss-btn"
          onClick={dismiss}
        >
          <CloseRounded />
        </IconButton>
      }
    >
      <Stack direction="row" alignItems="center" flexWrap="wrap" columnGap={1} sx={{ width: '100%' }}>
        <Typography level="title-sm" data-testid="status-incident-banner-title">
          {lead.title}
        </Typography>
        {active.length > 1 && (
          <Typography level="body-sm" data-testid="status-incident-banner-more">
            {t('status_incident.more', { count: active.length - 1 })}
          </Typography>
        )}
        <Link
          level="body-sm"
          href={active.length > 1 ? href : incidentHref}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="status-incident-banner-link"
        >
          {t('status_incident.view')}
        </Link>
      </Stack>
    </Alert>
  );
}

/** Shows active published incidents to signed-in users, from the same files the status page reads. */
export function IncidentBanner({ history }: { history?: PathnameSource }) {
  const userId = useUser(s => s.currentUser?.id ?? null);
  const pathname = usePathnameSource(history);
  if (!userId || isPublicStatusPath(pathname)) return null;
  return <ActiveIncidentBanner userId={userId} />;
}
