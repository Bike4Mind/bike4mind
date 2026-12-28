import { useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { AppIcon } from './AppIcon';
import { BROWSER_PERMISSIONS, installFailureText, openApp, type InstalledAppsApi } from './installedApps';

/** The consent step: what will be installed and what it may do. Mounted only while open. */
export function InstallAppDialog({
  api,
  artifactId,
  version,
  title,
  onClose,
}: {
  api: InstalledAppsApi;
  artifactId: string;
  version: number;
  title: string;
  onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [installed, setInstalled] = useState<{ appId: string | null } | null>(null);

  const install = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await api.install({ artifactId, artifactVersion: version });
      if (result.status === 'installed') setInstalled({ appId: result.appId });
      else setError(installFailureText(result));
    } catch {
      setError(installFailureText({ status: 'failed', reason: 'unavailable' }));
    }
    setPending(false);
  };

  const open = async (appId: string) => {
    setPending(true);
    setError(null);
    const failure = await openApp(api, appId);
    if (failure === null) return onClose();
    setError(failure);
    setPending(false);
  };

  return (
    <Modal open onClose={pending ? undefined : onClose}>
      <ModalDialog size="sm" sx={{ maxWidth: 440 }} data-testid="install-app-dialog">
        <DialogTitle>{installed ? 'App installed' : 'Install as app'}</DialogTitle>
        <DialogContent>
          <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mb: 1.5, minWidth: 0 }}>
            <AppIcon name={title} />
            <Box sx={{ minWidth: 0 }}>
              <Typography level="title-md" sx={{ overflowWrap: 'anywhere' }} data-testid="install-app-name">
                {title}
              </Typography>
              <Typography level="body-xs" textColor="text.tertiary">
                {`Version ${version}`}
              </Typography>
            </Box>
          </Stack>
          {installed ? (
            <Typography level="body-sm">Find it under Installed in Artifacts.</Typography>
          ) : (
            <Box component="ul" sx={{ m: 0, pl: 2.5 }} data-testid="install-app-permissions">
              {BROWSER_PERMISSIONS.map(line => (
                <Typography component="li" level="body-sm" key={line}>
                  {line}
                </Typography>
              ))}
            </Box>
          )}
          {error && (
            <Alert color="danger" variant="soft" size="sm" sx={{ mt: 1.5 }} data-testid="install-app-error">
              {error}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          {!installed && (
            <Button loading={pending} onClick={() => void install()} data-testid="install-app-confirm-btn">
              Install
            </Button>
          )}
          {installed?.appId && (
            <Button loading={pending} onClick={() => void open(installed.appId!)} data-testid="install-app-open-btn">
              Open
            </Button>
          )}
          <Button
            variant="plain"
            color="neutral"
            disabled={pending}
            onClick={onClose}
            data-testid="install-app-close-btn"
          >
            {installed ? 'Done' : 'Cancel'}
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
