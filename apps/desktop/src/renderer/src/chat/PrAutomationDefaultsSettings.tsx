import { useCallback, useEffect, useState } from 'react';
import Stack from '@mui/joy/Stack';
import Switch from '@mui/joy/Switch';
import Typography from '@mui/joy/Typography';
import { AUTO_FIX_LABEL, AUTO_REVIEW_LABEL } from '@shared/pullRequest';
import {
  PR_AUTOMATION_OPTIONS,
  PR_DEFAULT_KEYS,
  PR_REVIEW_AUTOMATION_KEYS,
  type PrAutomationDefaults,
  type PrDefaultKey,
} from '@shared/prAutomationDefaults';

const LABELS: Record<PrDefaultKey, string> = {
  autoFix: AUTO_FIX_LABEL,
  autoMerge: 'Auto-merge when ready',
  autoArchive: 'Auto-archive on merge or close',
  reviewAutoReview: AUTO_REVIEW_LABEL,
  reviewAutoMerge: 'Auto-merge when ready',
  reviewAutoArchive: 'Auto-archive on merge or close',
};

const TEST_IDS: Record<PrDefaultKey, string> = {
  autoFix: 'settings-pr-default-autofix-switch',
  autoMerge: 'settings-pr-default-automerge-switch',
  autoArchive: 'settings-pr-default-autoarchive-switch',
  reviewAutoReview: 'settings-pr-review-default-autoreview-switch',
  reviewAutoMerge: 'settings-pr-review-default-automerge-switch',
  reviewAutoArchive: 'settings-pr-review-default-autoarchive-switch',
};

const GROUPS: readonly { title: string; testId: string; keys: readonly PrDefaultKey[] }[] = [
  { title: 'Your pull requests', testId: 'settings-pr-defaults-author', keys: PR_AUTOMATION_OPTIONS },
  { title: 'Pull requests you review', testId: 'settings-pr-defaults-review', keys: PR_REVIEW_AUTOMATION_KEYS },
];

export function prAutomationDefaultsSummary(defaults: PrAutomationDefaults | null): string {
  if (defaults === null) return 'Loading';
  const on = PR_DEFAULT_KEYS.filter(key => defaults[key]).length;
  if (on === 0) return 'All off for new pull requests';
  if (on === PR_DEFAULT_KEYS.length) return 'All on for new pull requests';
  return `${on} of ${PR_DEFAULT_KEYS.length} on for new pull requests`;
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
  const save = useCallback(async (option: PrDefaultKey, enabled: boolean) => {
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
  onChange: (option: PrDefaultKey, enabled: boolean) => void;
  error: string | null;
}) {
  return (
    <Stack spacing={1.5}>
      {GROUPS.map(group => (
        <Stack key={group.testId} spacing={1} data-testid={group.testId}>
          <Typography level="body-xs" fontWeight="lg" textColor="text.secondary">
            {group.title}
          </Typography>
          {group.keys.map(key => (
            <Typography
              key={key}
              component="label"
              level="body-sm"
              startDecorator={
                <Switch
                  size="sm"
                  checked={defaults?.[key] === true}
                  disabled={defaults === null}
                  onChange={event => onChange(key, event.target.checked)}
                  slotProps={{
                    input: { 'aria-label': `${group.title}: ${LABELS[key]}`, 'data-testid': TEST_IDS[key] },
                  }}
                />
              }
              sx={{ gap: 1 }}
            >
              {LABELS[key]}
            </Typography>
          ))}
        </Stack>
      ))}
      {error && (
        <Typography level="body-xs" color="danger" role="alert" data-testid="settings-pr-defaults-error">
          {error}
        </Typography>
      )}
    </Stack>
  );
}
