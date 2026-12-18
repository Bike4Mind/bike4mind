import { useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import MenuItem from '@mui/joy/MenuItem';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { AppInfo } from '@shared/ipc';
import { ChevronRightIcon } from '../chat/icons';
import { VISUALLY_HIDDEN } from '../visuallyHidden';

function Row({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <Stack direction="row" justifyContent="space-between" spacing={2} data-testid={testId}>
      <Typography level="body-xs" textColor="text.tertiary" sx={{ flexShrink: 0 }}>
        {label}
      </Typography>
      <Typography level="body-xs" fontFamily="monospace" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        {value}
      </Typography>
    </Stack>
  );
}

/**
 * The footer of the account menu: the app's version, as a menu item that opens About and updates.
 * `attention` is the pending update's label (see updateAttention); it adds a dot, never a second
 * source of truth for the update state.
 */
export function RuntimeInfo({ onOpen, attention }: { onOpen: () => void; attention?: string }) {
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.b4m.getAppInfo().then(info => {
      if (!cancelled) setAppInfo(info);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!appInfo) {
    return (
      <Box sx={{ px: 1.5, py: 0.75 }}>
        <Typography level="body-xs" textColor="text.tertiary">
          Loading runtime info over IPC...
        </Typography>
      </Box>
    );
  }

  return (
    <Tooltip title="About and updates" placement="right" variant="soft" size="sm">
      <MenuItem onClick={onOpen} data-testid="account-menu-app-version-btn" sx={{ alignItems: 'flex-start', gap: 1 }}>
        <Stack spacing={0.5} sx={{ flex: 1, minWidth: 0 }}>
          {/* The app's own version only. The Electron, Node and Chromium versions stay on the
          AppInfo payload - they cost nothing to carry and a diagnostics view would want them -
          but in the account menu they are three lines of noise under the one that is read. */}
          <Row label="App" value={appInfo.appVersion} testId="runtime-info-app-row" />
          {appInfo.versionBasis ? (
            // A sentence, not a value: it gets the full width instead of a wrapped monospace column.
            <Typography
              level="body-xs"
              textColor="text.tertiary"
              sx={{ overflowWrap: 'anywhere' }}
              data-testid="runtime-info-version-basis-row"
            >
              {appInfo.versionBasis}
            </Typography>
          ) : null}
        </Stack>
        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', flexShrink: 0, color: 'text.tertiary' }}>
          {attention && (
            <>
              <Box
                aria-hidden
                data-testid="account-menu-app-version-dot"
                sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: 'primary.solidBg' }}
              />
              <Box component="span" sx={VISUALLY_HIDDEN}>
                {attention === 'Restart' ? 'Restart to update' : 'Update available'}
              </Box>
            </>
          )}
          <ChevronRightIcon />
        </Stack>
      </MenuItem>
    </Tooltip>
  );
}
