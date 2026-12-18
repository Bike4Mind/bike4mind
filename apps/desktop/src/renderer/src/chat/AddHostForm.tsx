import { useEffect, useRef, useState, type FormEvent } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import LinearProgress from '@mui/joy/LinearProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ManualHostAddState } from '@shared/hostConnection';
import { parseSshTargetInput, sshRouteLabel, SSH_TARGET_ERROR_MESSAGES } from '@shared/sshTarget';
import { useManualHostAdd } from '../host/useManualHostAdd';
import { HostKeyDialog } from './HostKeyDialog';
import { HostErrorDetail } from './HostStatus';
import { ipcErrorDetail } from './ipcErrorDetail';

/**
 * "Add a machine" at the top of Connections: type `host`, `user@host`, `user@host:port` or an
 * `ssh://` address and press Enter. The text is checked here for fast feedback only; main parses
 * it again, tests the connection, and only then saves the host (ManualHostAdder). Main owns the
 * add, so the progress and outcome shown here are its state, and a page reopened mid-test picks
 * them up with the text the user typed. An outcome shows until the text is edited; a page opened
 * later shows a failure (to fix and retry) but not an old success. A test that stops at a host key
 * nobody knows yet pauses on HostKeyDialog; trusting it carries the same add on.
 */
export function AddHostForm() {
  const state = useManualHostAdd();
  const [text, setText] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // Main's outcomes at or below this revision are older than the text in the field, so not shown.
  const [hiddenUpTo, setHiddenUpTo] = useState<number | null>(null);
  const seen = useRef<{ revision: number; status: ManualHostAddState['status'] } | null>(null);
  // The add is in main's hands while it tests or waits on the host key question.
  const testing = state?.status === 'testing' || state?.status === 'hostKeyConfirmation';
  const outcomeShown = state !== null && hiddenUpTo !== null && state.revision > hiddenUpTo;

  // Keyed on the revision, not the status: a quick answer can replace `testing` before it renders.
  useEffect(() => {
    if (!state) return;
    const previous = seen.current;
    seen.current = { revision: state.revision, status: state.status };
    if (previous === null) {
      // A page opened mid-test or after a failure shows what was typed, so it can be fixed and retried.
      if (state.status !== 'idle' && state.status !== 'added') setText(state.input);
      setHiddenUpTo(state.status === 'failed' ? state.revision - 1 : state.revision);
      return;
    }
    if (state.revision <= previous.revision) return;
    // An add that ends keeps the typed text on failure and hands focus back to fix it; a success clears it.
    const wasRunning = previous.status === 'testing' || previous.status === 'hostKeyConfirmation';
    if (state.status === 'failed' || (state.status === 'idle' && wasRunning)) {
      inputRef.current?.focus();
    }
    if (state.status === 'added') setText('');
  }, [state]);

  // The outcome on show was for the old text; editing starts over. Main keeps it for other windows.
  const edit = (next: string) => {
    setText(next);
    setInputError(null);
    setHiddenUpTo(state?.revision ?? 0);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (testing || submitting) return;
    const parsed = parseSshTargetInput(text);
    if (!parsed.ok) {
      setInputError(SSH_TARGET_ERROR_MESSAGES[parsed.error]);
      inputRef.current?.focus();
      return;
    }
    setSubmitting(true);
    try {
      await window.b4m.host.addManualSshHost(text);
    } catch (error) {
      setInputError(ipcErrorDetail(error));
      inputRef.current?.focus();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Stack
      spacing={1}
      component="form"
      onSubmit={event => void submit(event)}
      noValidate
      data-testid="connections-add-form"
    >
      <FormControl error={inputError !== null}>
        <FormLabel>Add a machine</FormLabel>
        <Stack direction="row" spacing={1}>
          <Input
            slotProps={{
              input: {
                ref: inputRef,
                'aria-describedby': 'connections-add-help',
                autoCapitalize: 'off',
                autoCorrect: 'off',
                spellCheck: false,
                'data-testid': 'connections-add-input',
              },
            }}
            sx={{ flex: 1, minWidth: 0 }}
            placeholder="user@example-host"
            value={text}
            disabled={testing}
            onChange={event => edit(event.target.value)}
            autoComplete="off"
          />
          {testing ? (
            <Button
              variant="outlined"
              color="neutral"
              onClick={() => void window.b4m.host.cancelManualSshHost()}
              data-testid="connections-add-cancel-btn"
            >
              Cancel
            </Button>
          ) : (
            <Button type="submit" loading={submitting} disabled={text.trim() === ''} data-testid="connections-add-btn">
              Add
            </Button>
          )}
        </Stack>
        <FormHelperText id="connections-add-help" data-testid={inputError ? 'connections-add-input-error' : undefined}>
          {inputError ??
            'A host name or address, like example-host, user@example-host or user@example-host:2222. Desktop signs in with your SSH keys or agent, never a password.'}
        </FormHelperText>
      </FormControl>

      {state?.status === 'testing' && (
        <Stack spacing={0.5} role="status" aria-live="polite" data-testid="connections-add-testing">
          <Typography level="body-xs">Testing the connection to {sshRouteLabel(state.route)}...</Typography>
          <LinearProgress size="sm" aria-label="Testing the connection" />
        </Stack>
      )}
      {state?.status === 'hostKeyConfirmation' && (
        <HostKeyDialog
          key={state.revision}
          offer={state.hostKey}
          onTrust={offer => window.b4m.host.confirmManualSshHostKey(offer.fingerprint)}
          onCancel={() => void window.b4m.host.cancelManualSshHost()}
        />
      )}
      {outcomeShown && state?.status === 'failed' && (
        <div role="alert">
          <HostErrorDetail failure={state.failure} route={state.route} testId="connections-add-failure" />
        </div>
      )}
      {outcomeShown && state?.status === 'added' && (
        <Alert color="success" size="sm" role="status" data-testid="connections-add-success">
          {state.existing
            ? `${sshRouteLabel(state.route)} is already in your list.`
            : `Added ${sshRouteLabel(state.route)}.`}
        </Alert>
      )}
    </Stack>
  );
}
