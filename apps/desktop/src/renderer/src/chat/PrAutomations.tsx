import { useState } from 'react';
import Checkbox from '@mui/joy/Checkbox';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  AUTO_FIX_LABEL,
  AUTO_REVIEW_LABEL,
  isReviewerBinding,
  type PrActionResult,
  type PrBarState,
  type PrOption,
} from '@shared/pullRequest';

/** One line under the auto-merge box saying who merges and what it is waiting for. */
export function autoMergeDescription(state: PrBarState): string {
  const queue = state.snapshot?.mergeQueue?.enabled === true;
  const who =
    state.autoMerge.mode === 'desktop'
      ? `This app ${queue ? 'adds it to the merge queue' : 'merges'} once it is approved, every check has passed and there are no conflicts, while the app is running.`
      : 'Armed on GitHub, which merges once branch protection is satisfied.';
  return state.autoMerge.note ? `${who} ${state.autoMerge.note}` : who;
}

/** One line under the auto-fix box: what it is doing now, and how many attempts are left. */
export function autoFixDescription(state: PrBarState): string {
  const { status, attempts, max, note } = state.autoFix;
  if (note) return note;
  if (status === 'exhausted') return `Gave up after ${max} attempts. Re-check the box to allow more.`;
  return `Watching for failed checks, merge conflicts and new review comments. ${attempts} of ${max} attempts used.`;
}

/** One line under the auto review box: what it is doing now, and how many reviews are left. */
export function autoReviewDescription(state: PrBarState): string {
  const { status, attempts, max, note } = state.autoReview;
  if (note) return note;
  if (status === 'exhausted') return `Stopped after ${max} reviews. Re-check the box to allow more.`;
  return `Watching for new commits after your change request, a dismissed approval, or a re-request. ${attempts} of ${max} reviews used.`;
}

/**
 * The automation checkboxes under the popover's divider. Each one is consent for this PR only,
 * and each change is confirmed by main before the box moves: the box shows what main holds.
 */
export function PrAutomations({
  state,
  onSetOption,
}: {
  state: PrBarState;
  onSetOption: (option: PrOption, enabled: boolean) => Promise<PrActionResult>;
}) {
  const [busy, setBusy] = useState<PrOption | null>(null);
  const [error, setError] = useState<string | null>(null);
  const binding = state.binding;
  if (!binding) return null;

  const toggle = (option: PrOption, enabled: boolean) => {
    setBusy(option);
    setError(null);
    void onSetOption(option, enabled)
      .then(result => setError(result.ok ? null : result.error))
      .finally(() => setBusy(null));
  };

  const snapshot = state.snapshot;
  const noMethod = !!snapshot && snapshot.repoSettings.allowedMethods.length === 0;
  // A reviewer re-reviews; only the author's own session may push fixes to the branch.
  const reviewer = isReviewerBinding(binding);

  return (
    <Stack spacing={0.75} data-testid="pr-ci-automations">
      {reviewer ? (
        <>
          <Checkbox
            size="sm"
            label={AUTO_REVIEW_LABEL}
            checked={binding.autoReview === true}
            disabled={busy !== null}
            onChange={event => toggle('autoReview', event.target.checked)}
            slotProps={{ input: { 'data-testid': 'pr-review-auto-checkbox' } }}
          />
          {binding.autoReview && (
            <Typography
              level="body-xs"
              textColor={state.autoReview.status === 'exhausted' ? 'warning.plainColor' : 'text.tertiary'}
              sx={{ pl: 3.5 }}
              data-testid="pr-review-auto-note"
            >
              {autoReviewDescription(state)}
            </Typography>
          )}
        </>
      ) : (
        <>
          <Checkbox
            size="sm"
            label={AUTO_FIX_LABEL}
            checked={binding.autoFix === true}
            disabled={busy !== null}
            onChange={event => toggle('autoFix', event.target.checked)}
            slotProps={{ input: { 'data-testid': 'pr-ci-autofix-checkbox' } }}
          />
          {binding.autoFix && (
            <Typography
              level="body-xs"
              textColor={state.autoFix.status === 'exhausted' ? 'warning.plainColor' : 'text.tertiary'}
              sx={{ pl: 3.5 }}
              data-testid="pr-ci-autofix-note"
            >
              {autoFixDescription(state)}
            </Typography>
          )}
        </>
      )}
      <Checkbox
        size="sm"
        label="Auto-merge when ready"
        checked={binding.autoMerge === true}
        disabled={busy !== null || noMethod}
        onChange={event => toggle('autoMerge', event.target.checked)}
        slotProps={{ input: { 'data-testid': 'pr-ci-automerge-checkbox' } }}
      />
      {binding.autoMerge && (
        <Typography level="body-xs" textColor="text.tertiary" sx={{ pl: 3.5 }} data-testid="pr-ci-automerge-note">
          {autoMergeDescription(state)}
        </Typography>
      )}
      {/* Shown after the box has unchecked itself: the refusal is the reason it did. */}
      {state.autoMerge.error && (
        <Typography level="body-xs" textColor="danger.plainColor" sx={{ pl: 3.5 }} data-testid="pr-ci-automerge-error">
          {state.autoMerge.error}
        </Typography>
      )}
      <Checkbox
        size="sm"
        label="Auto-archive on merge or close"
        checked={binding.autoArchive === true}
        disabled={busy !== null}
        onChange={event => toggle('autoArchive', event.target.checked)}
        slotProps={{ input: { 'data-testid': 'pr-ci-autoarchive-checkbox' } }}
      />
      {error && (
        <Typography level="body-xs" textColor="danger.plainColor" data-testid="pr-ci-option-error">
          {error}
        </Typography>
      )}
    </Stack>
  );
}
