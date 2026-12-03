import { useCallback, useEffect, useState } from 'react';
import Stack from '@mui/joy/Stack';
import Switch from '@mui/joy/Switch';
import Typography from '@mui/joy/Typography';
import { AUTO_FIX_LABEL } from '@shared/pullRequest';
import { PR_AUTOMATION_OPTIONS, type PrAutomationDefaults, type PrDefaultOption } from '@shared/prAutomationDefaults';

const LABELS: Record<PrDefaultOption, string> = {
  autoFix: AUTO_FIX_LABEL,
  autoMerge: 'Auto-merge when ready',
  autoArchive: 'Auto-archive on merge or close',
};

const TEST_IDS: Record<PrDefaultOption, string> = {
  autoFix: 'settings-pr-default-autofix-switch',
  autoMerge: 'settings-pr-default-automerge-switch',
  autoArchive: 'settings-pr-default-autoarchive-switch',
};

export function prAutomationDefaultsSummary(defaults: PrAutomationDefaults | null): string {
  if (defaults === null) return 'Loading';
  const on = PR_AUTOMATION_OPTIONS.filter(option => defaults[option]).length;
  if (on === 0) return 'All off for new pull requests';
  if (on === PR_AUTOMATION_OPTIONS.length) return 'All on for new pull requests';
  return `${on} of ${PR_AUTOMATION_OPTIONS.length} on for new pull requests`;
}

/** Loaded from main, which owns and validates the value. */
export function usePrAutomationDefaults() {
  const [defaults, setDefaults] = useState<PrAutomationDefaults | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void window.b4m.pullRequests
      .getAutomationDefaults()
      .then(next => {
        if (live) setDefaults(next);
      })
      .catch(err => {
        if (live) setError(`Could not load this setting. ${String(err)}`);
      });
    return () => {
      live = false;
    };
  }, []);
  const save = useCallback(async (option: PrDefaultOption, enabled: boolean) => {
    setError(null);
    try {
      setDefaults(await window.b4m.pullRequests.setAutomationDefault(option, enabled));
    } catch (err) {
      setError(`Could not save this setting. ${String(err)}`);
    }
  }, []);
  return [defaults, save, error] as const;
}

export function PrAutomationDefaultsSettings({
  defaults,
  onChange,
  error,
}: {
  defaults: PrAutomationDefaults | null;
  onChange: (option: PrDefaultOption, enabled: boolean) => void;
  error: string | null;
}) {
  return (
    <Stack spacing={1}>
      {PR_AUTOMATION_OPTIONS.map(option => (
        <Typography
          key={option}
          component="label"
          level="body-sm"
          startDecorator={
            <Switch
              size="sm"
              checked={defaults?.[option] === true}
              disabled={defaults === null}
              onChange={event => onChange(option, event.target.checked)}
              slotProps={{ input: { 'aria-label': LABELS[option], 'data-testid': TEST_IDS[option] } }}
            />
          }
          sx={{ gap: 1 }}
        >
          {LABELS[option]}
        </Typography>
      ))}
      {error && (
        <Typography level="body-xs" color="danger" role="alert" data-testid="settings-pr-defaults-error">
          {error}
        </Typography>
      )}
    </Stack>
  );
}
