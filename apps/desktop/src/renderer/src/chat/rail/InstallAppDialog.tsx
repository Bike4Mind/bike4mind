import { useState } from 'react';
import { APP_NAME_MAX_LENGTH } from '@bike4mind/common';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { initialOf } from '../artifactLibrary';
import { AppIcon } from './AppIcon';
import { BROWSER_PERMISSIONS, installFailureText, openApp, type InstalledAppsApi } from './installedApps';

/** Cuts to the limit on a code-point boundary, so neither a preset nor a paste leaves half an emoji. */
function clampName(value: string): string {
  if (value.length <= APP_NAME_MAX_LENGTH) return value;
  let clamped = '';
  for (const char of value) {
    if (clamped.length + char.length > APP_NAME_MAX_LENGTH) break;
    clamped += char;
  }
  return clamped;
}

// Escaped to keep the source ASCII.
const ICON_CHOICES = [
  '\u{1F680}',
  '\u{1F4CA}',
  '\u{1F4C8}',
  '\u{1F4DD}',
  '\u{1F4C5}',
  '\u{23F0}',
  '\u{2705}',
  '\u{1F4A1}',
  '\u{1F9EE}',
  '\u{1F3AE}',
  '\u{1F3A8}',
  '\u{1F3B5}',
  '\u{1F4B0}',
  '\u{1F6D2}',
  '\u{1F4DA}',
  '\u{2B50}',
];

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
  // The input's maxLength cuts neither a preset value nor a paste on a code-point boundary.
  const initialName = clampName(title);
  const [name, setName] = useState(initialName);
  const [icon, setIcon] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [installed, setInstalled] = useState<{ appId: string | null } | null>(null);

  const chosenName = name.trim();
  const displayName = chosenName || title;
  const renamed = name !== initialName;

  const install = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await api.install({
        artifactId,
        artifactVersion: version,
        ...(renamed ? { name: chosenName } : {}),
        ...(icon === null ? {} : { icon }),
      });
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
            <AppIcon name={displayName} icon={icon} />
            <Box sx={{ minWidth: 0 }}>
              <Typography level="title-md" sx={{ overflowWrap: 'anywhere' }} data-testid="install-app-name">
                {displayName}
              </Typography>
              <Typography level="body-xs" textColor="text.tertiary">
                {`Version ${version}`}
              </Typography>
            </Box>
          </Stack>
          {!installed && (
            <Stack spacing={1} sx={{ mb: 1.5 }}>
              <Input
                value={name}
                onChange={event => setName(clampName(event.target.value))}
                disabled={pending}
                slotProps={{
                  input: {
                    maxLength: APP_NAME_MAX_LENGTH,
                    'aria-label': 'App name',
                    'data-testid': 'install-app-name-input',
                  },
                }}
              />
              <Stack direction="row" useFlexGap flexWrap="wrap" spacing={0.5} role="group" aria-label="App icon">
                {[null, ...ICON_CHOICES].map((choice, index) => (
                  <IconButton
                    key={choice ?? 'default'}
                    size="sm"
                    variant={icon === choice ? 'soft' : 'plain'}
                    color={icon === choice ? 'primary' : 'neutral'}
                    aria-pressed={icon === choice}
                    aria-label={choice ?? 'Default icon'}
                    disabled={pending}
                    onClick={() => setIcon(choice)}
                    data-testid={`install-app-icon-${index}-btn`}
                  >
                    {choice ?? initialOf(displayName)}
                  </IconButton>
                ))}
              </Stack>
            </Stack>
          )}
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
            <Button
              loading={pending}
              disabled={renamed && !chosenName}
              onClick={() => void install()}
              data-testid="install-app-confirm-btn"
            >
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
