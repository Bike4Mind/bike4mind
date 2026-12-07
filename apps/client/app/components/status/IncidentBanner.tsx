import { useState } from 'react';
import { Alert, IconButton, Link, Stack, Typography } from '@mui/joy';
import CloseRounded from '@mui/icons-material/CloseRounded';
import type { MergedIncident } from '@bike4mind/common/status';
import { isPublicStatusPath } from '@bike4mind/common/status';
import { useStatusData } from '@bike4mind/status-ui/data';
import { useAdminSettingFlag } from '@client/app/contexts/AdminSettingsContext';
import { useUser } from '@client/app/contexts/UserContext';
import { externalStatusOrigin } from '@client/app/routes/status/statusSite';
import { usePathnameSource, type PathnameSource } from '@client/app/hooks/usePathnameSource';
import { statusDataSource, statusPageUrl } from './statusData';

const DISMISSED_KEY = 'status-incident-banner-dismissed';

const COLOR = { none: 'neutral', minor: 'warning', major: 'danger', critical: 'danger' } as const;

/** A dismissal covers one incident at one status, so a later status change shows it again. */
const dismissKey = (incident: MergedIncident) => `${incident.id}:${incident.status}`;

function readDismissed(): Set<string> {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(DISMISSED_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeDismissed(keys: Set<string>) {
  try {
    sessionStorage.setItem(DISMISSED_KEY, JSON.stringify([...keys]));
  } catch {
    // Storage can be unavailable (private mode, quota); the dismissal then lasts for this render tree only.
  }
}

/** The polling half, mounted only for signed-in users off the status pages so nobody else fetches. */
function ActiveIncidentBanner() {
  const { merged } = useStatusData(statusDataSource());
  const [dismissed, setDismissed] = useState(readDismissed);

  const active = merged.incidents.filter(
    incident => incident.active && incident.kind === 'incident' && !dismissed.has(dismissKey(incident))
  );
  if (merged.mode === 'unavailable' || active.length === 0) return null;

  const lead = active[0];
  const href = statusPageUrl();
  const incidentHref = `${href}/incidents/${lead.id}`;
  const dismiss = () => {
    const next = new Set(dismissed);
    for (const incident of active) next.add(dismissKey(incident));
    writeDismissed(next);
    setDismissed(next);
  };

  return (
    <Alert
      role="status"
      aria-label="Service incident"
      data-testid="status-incident-banner"
      color={COLOR[lead.impact]}
      sx={{ borderRadius: 0, flexShrink: 0, py: 0.75 }}
      endDecorator={
        <IconButton
          size="sm"
          variant="plain"
          color={COLOR[lead.impact]}
          aria-label="Dismiss"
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
            and {active.length - 1} more {active.length === 2 ? 'incident' : 'incidents'}
          </Typography>
        )}
        <Link
          level="body-sm"
          href={active.length > 1 ? href : incidentHref}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="status-incident-banner-link"
        >
          View status
        </Link>
      </Stack>
    </Alert>
  );
}

/** Shows active published incidents to signed-in users, from the same files the status page reads. */
export function IncidentBanner({ history }: { history?: PathnameSource }) {
  const signedIn = useUser(s => !!s.currentUser);
  const pathname = usePathnameSource(history);
  // Without a status site the files come from /api/status, which answers 404 while the page is off.
  const pageServed = useAdminSettingFlag('statusPagePublicEnabled');
  if (!signedIn || isPublicStatusPath(pathname)) return null;
  if (!externalStatusOrigin() && !pageServed) return null;
  return <ActiveIncidentBanner />;
}
