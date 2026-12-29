import { useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import Alert from '@mui/joy/Alert';
import type { InstalledAppSummary } from '@shared/installedApps';
import { AppIcon } from './AppIcon';
import {
  BROWSER_PERMISSIONS,
  capabilityList,
  openApp,
  uninstallFailureText,
  type InstalledAppsApi,
} from './installedApps';

const nameOf = (app: InstalledAppSummary) => app.name ?? 'Unnamed app';

function statusOf(app: InstalledAppSummary): { label: string; color: 'success' | 'warning' | 'neutral' } | null {
  if (!app.supported) return { label: 'Needs an update', color: 'warning' };
  if (app.state === 'disabled') return { label: 'Turned off', color: 'warning' };
  return app.running ? { label: 'Running', color: 'success' } : null;
}

function Permissions({ app }: { app: InstalledAppSummary }) {
  return (
    <Box sx={{ pt: 1 }} data-testid={`installed-app-${app.appId}-permissions`}>
      {!app.supported ? (
        <Typography level="body-sm">This version of Bike4Mind cannot read this app&apos;s permissions.</Typography>
      ) : app.grants.length > 0 ? (
        <Typography level="body-sm">{`Allowed: ${capabilityList(app.grants)}`}</Typography>
      ) : (
        <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
          {BROWSER_PERMISSIONS.map(line => (
            <Typography component="li" level="body-sm" key={line}>
              {line}
            </Typography>
          ))}
        </Box>
      )}
      {app.declined.length > 0 && (
        <Typography level="body-sm">{`Declined: ${capabilityList(app.declined)}`}</Typography>
      )}
    </Box>
  );
}

function AppRow({
  app,
  api,
  onUninstall,
}: {
  app: InstalledAppSummary;
  api: InstalledAppsApi;
  onUninstall: (app: InstalledAppSummary) => void;
}) {
  const [showPermissions, setShowPermissions] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = statusOf(app);
  const testId = `installed-app-${app.appId}`;

  const open = async () => {
    setOpening(true);
    setError(null);
    setError(await openApp(api, app.appId));
    setOpening(false);
  };

  return (
    <Sheet variant="outlined" sx={{ borderRadius: 'lg', p: 1.5 }} data-testid={testId}>
      <Stack direction="row" spacing={1.5} alignItems="center" useFlexGap flexWrap="wrap">
        <AppIcon name={nameOf(app)} icon={app.icon} />
        <Box sx={{ flex: '1 1 160px', minWidth: 0 }}>
          <Typography level="title-md" noWrap title={nameOf(app)} data-testid={`${testId}-name`}>
            {nameOf(app)}
          </Typography>
          {app.artifactVersion !== null && (
            <Typography level="body-xs" textColor="text.tertiary">
              {`Version ${app.artifactVersion}`}
            </Typography>
          )}
        </Box>
        {status && (
          <Chip size="sm" variant="soft" color={status.color} data-testid={`${testId}-status`}>
            {status.label}
          </Chip>
        )}
        <Button
          size="sm"
          disabled={!app.runnable}
          loading={opening}
          onClick={() => void open()}
          data-testid={`${testId}-open-btn`}
        >
          Open
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          aria-expanded={showPermissions}
          onClick={() => setShowPermissions(shown => !shown)}
          data-testid={`${testId}-permissions-btn`}
        >
          Permissions
        </Button>
        <Button
          size="sm"
          variant="plain"
          color="danger"
          onClick={() => onUninstall(app)}
          data-testid={`${testId}-uninstall-btn`}
        >
          Uninstall
        </Button>
      </Stack>
      {showPermissions && <Permissions app={app} />}
      {error && (
        <Alert color="danger" variant="soft" size="sm" sx={{ mt: 1 }} data-testid={`${testId}-error`}>
          {error}
        </Alert>
      )}
    </Sheet>
  );
}

function UninstallDialog({
  app,
  api,
  onClose,
}: {
  app: InstalledAppSummary;
  api: InstalledAppsApi;
  onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const uninstall = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await api.uninstall(app.appId);
      if (result.status === 'uninstalled') return onClose();
      setError(uninstallFailureText(result));
    } catch {
      setError(uninstallFailureText({ status: 'failed', reason: 'unavailable' }));
    }
    setPending(false);
  };

  return (
    <Modal open onClose={pending ? undefined : onClose}>
      <ModalDialog role="alertdialog" size="sm" sx={{ maxWidth: 440 }} data-testid="uninstall-app-dialog">
        <DialogTitle>Uninstall &quot;{nameOf(app)}&quot;?</DialogTitle>
        <DialogContent>
          The app is uninstalled from your account and its data on this computer is deleted. Your other devices delete
          their copy the next time Bike4Mind connects there. The artifact stays.
          {error && (
            <Alert color="danger" variant="soft" size="sm" sx={{ mt: 1.5 }} data-testid="uninstall-app-error">
              {error}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button
            color="danger"
            loading={pending}
            onClick={() => void uninstall()}
            data-testid="uninstall-app-confirm-btn"
          >
            Uninstall
          </Button>
          <Button
            variant="plain"
            color="neutral"
            disabled={pending}
            onClick={onClose}
            data-testid="uninstall-app-cancel-btn"
          >
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

/** The Installed side of the Artifacts place: open, review permissions, uninstall. */
export function InstalledAppsList({ apps, api }: { apps: InstalledAppSummary[]; api: InstalledAppsApi }) {
  const [removing, setRemoving] = useState<InstalledAppSummary | null>(null);
  return (
    <>
      {apps.length === 0 ? (
        <Stack
          spacing={0.75}
          sx={{ maxWidth: 420, mx: 'auto', mt: 12, px: 2, textAlign: 'center' }}
          data-testid="installed-apps-empty"
        >
          <Typography level="title-md">No installed apps</Typography>
          <Typography level="body-sm" textColor="text.tertiary">
            Open an HTML or React artifact and choose Install as app.
          </Typography>
        </Stack>
      ) : (
        <Stack spacing={1} data-testid="installed-apps-list">
          {apps.map(app => (
            <AppRow key={app.appId} app={app} api={api} onUninstall={setRemoving} />
          ))}
        </Stack>
      )}
      {removing && <UninstallDialog app={removing} api={api} onClose={() => setRemoving(null)} />}
    </>
  );
}
