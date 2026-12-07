import { useCallback, useState, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { HostEntry, HostRunningWork } from '@shared/hostConnection';
import { hostCommands, useHostCommandError } from '../host/hostCommands';
import { hostActions, primaryHostAction, type HostAction } from '../host/hostPresentation';
import { hostOperations, installsStartedByApp, useHostOperation } from '../host/hostOperations';
import { useDesktopVersion } from '../host/useDesktopVersion';
import { SavedHostKeyReview } from './HostKeyDialog';
import { HostSignInSheet } from './HostSignInSheet';

const ACTION_LABEL: Record<HostAction, string> = {
  connect: 'Connect',
  reconnect: 'Reconnect',
  disconnect: 'Disconnect',
  install: 'Install',
  update: 'Update',
  installDesktopBuild: "Install this Desktop's version",
  signIn: 'Sign in',
  signInApp: 'Sign in',
  reviewHostKey: 'Review host key',
  uninstall: 'Uninstall...',
  remove: 'Remove',
};

type ReplaceAction = 'update' | 'installDesktopBuild';

const REPLACE_WORDS: Record<ReplaceAction, { title: string; confirm: string; unlisted: string; stops: string }> = {
  update: {
    title: 'Update',
    confirm: 'Update and interrupt',
    unlisted:
      'This host runs an older version, so what it is doing cannot be listed. Updating may interrupt work in progress.',
    stops: 'Updating stops them.',
  },
  installDesktopBuild: {
    title: "Install this Desktop's version on",
    confirm: 'Install and interrupt',
    unlisted: 'What this host is doing cannot be listed. Installing may interrupt work in progress.',
    stops: 'Installing stops them.',
  },
};

const UNINSTALL_WORDS = {
  unlisted:
    'This host runs an older version, so what it is doing cannot be listed. Uninstalling may interrupt work in progress.',
  stops: 'Uninstalling stops them.',
};

function describeWork(work: HostRunningWork, action: ReplaceAction | 'uninstall'): string {
  const words = action === 'uninstall' ? UNINSTALL_WORDS : REPLACE_WORDS[action];
  if (work.kind === 'unknown') return words.unlisted;
  const count = work.sessions.length;
  return `${count} ${count === 1 ? 'session is' : 'sessions are'} running on it. ${words.stops}`;
}

/** The one place Desktop asks before writing to a machine: what is written, and where. */
function InstallConsentDialog({
  label,
  onConfirm,
  onCancel,
}: {
  label: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal open onClose={onCancel} data-testid="host-install-consent">
      <ModalDialog size="md" sx={{ width: 440, maxWidth: 'calc(100vw - 32px)' }}>
        <DialogTitle>Install the Bike4Mind host on {label}?</DialogTitle>
        <DialogContent>
          <Typography level="body-sm">
            Desktop copies the host program, and the Node runtime it runs on, to <code>~/.b4m/host</code> on {label}{' '}
            over your SSH connection. Nothing outside that folder is changed, and the machine needs no Node.js of its
            own.
          </Typography>
          <Typography level="body-sm" sx={{ mt: 1 }}>
            You are asked once. Later updates that interrupt nothing run without asking.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={onConfirm} data-testid="host-install-consent-confirm-btn">
            Install
          </Button>
          <Button variant="plain" color="neutral" onClick={onCancel} data-testid="host-install-consent-cancel-btn">
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

function UpdateConfirmDialog({
  label,
  work,
  action,
  onConfirm,
  onCancel,
}: {
  label: string;
  work: HostRunningWork;
  action: ReplaceAction;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal open onClose={onCancel} data-testid="host-update-confirm">
      <ModalDialog size="md" sx={{ width: 440, maxWidth: 'calc(100vw - 32px)' }} color="warning" variant="outlined">
        <DialogTitle>
          {REPLACE_WORDS[action].title} {label} while it is working?
        </DialogTitle>
        <DialogContent>
          <Typography level="body-sm" data-testid="host-update-confirm-work">
            {describeWork(work, action)}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button color="warning" onClick={onConfirm} data-testid="host-update-confirm-btn">
            {REPLACE_WORDS[action].confirm}
          </Button>
          <Button variant="plain" color="neutral" onClick={onCancel} data-testid="host-update-cancel-btn">
            Not now
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

function RemoveConfirmDialog({
  label,
  onConfirm,
  onCancel,
}: {
  label: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal open onClose={onCancel} data-testid="host-remove-confirm">
      <ModalDialog size="md" sx={{ width: 420, maxWidth: 'calc(100vw - 32px)' }}>
        <DialogTitle>Remove {label}?</DialogTitle>
        <DialogContent>
          <Typography level="body-sm">
            Its projects leave the sidebar, and any host key you trusted for it in Desktop is forgotten, so adding it
            again asks you to check the key again. Nothing on that machine is changed.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button color="danger" onClick={onConfirm} data-testid="host-remove-confirm-btn">
            Remove
          </Button>
          <Button variant="plain" color="neutral" onClick={onCancel} data-testid="host-remove-cancel-btn">
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

/** Asks before an uninstall, and again with the work it would stop when the daemon has some running. */
function UninstallConfirmDialog({
  label,
  work,
  busy,
  blocked,
  onConfirm,
  onCancel,
}: {
  label: string;
  work: HostRunningWork | null;
  /** This dialog's own uninstall is running. */
  busy: boolean;
  /** Another operation on the host is running, so a confirm would do nothing. */
  blocked: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    // Main cannot stop an uninstall once it has started, so the dialog stays until it ends.
    <Modal open onClose={busy ? undefined : onCancel} data-testid="host-uninstall-confirm">
      <ModalDialog size="md" sx={{ width: 440, maxWidth: 'calc(100vw - 32px)' }} color="danger" variant="outlined">
        <DialogTitle>Uninstall from {label}?</DialogTitle>
        <DialogContent>
          <Typography level="body-sm">
            Desktop stops the host program on {label} and deletes <code>~/.b4m/host</code> there, including the
            host&apos;s sign-in. Then {label} is removed from Desktop.
          </Typography>
          {work && (
            <Typography level="body-sm" sx={{ mt: 1 }} data-testid="host-uninstall-confirm-work">
              {describeWork(work, 'uninstall')}
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button
            color="danger"
            loading={busy}
            disabled={blocked}
            onClick={onConfirm}
            data-testid="host-uninstall-confirm-btn"
          >
            {work ? 'Uninstall and interrupt' : 'Uninstall'}
          </Button>
          <Button
            variant="plain"
            color="neutral"
            disabled={busy}
            onClick={onCancel}
            data-testid="host-uninstall-cancel-btn"
          >
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

const unreachable = (action: never): never => {
  throw new Error(`Unhandled host action ${String(action)}`);
};

type Dialog = 'consent' | 'signIn' | 'remove' | ReplaceAction | 'uninstall' | 'hostKey' | null;

export type HostActionsController = {
  actions: readonly HostAction[];
  primary: HostAction | null;
  busy: boolean;
  error: string | null;
  run: (action: HostAction) => void;
  /** The dialogs behind the actions. Render them outside any popup the buttons sit in, or closing it closes them. */
  dialogs: ReactNode;
};

/**
 * What a host's state lets the user do, and the dialogs behind it: consent before an install, a
 * question before an update that would interrupt work, and the sign-in sheet. `allowed` narrows
 * the set for a surface that offers fewer (the sidebar panel has no Install or Remove).
 */
export function useHostActions(entry: HostEntry, allowed?: readonly HostAction[]): HostActionsController {
  const desktopVersion = useDesktopVersion();
  const operation = useHostOperation(entry.hostId);
  const [dialog, setDialog] = useState<Dialog>(null);
  const error = useHostCommandError(entry.hostId);
  // Consent is main's record, so a second install on this host does not ask and another host does.
  // A host main installs on its own needs none; an update still asks before interrupting work.
  const consented = entry.installConsent === true || installsStartedByApp(entry);

  const install = useCallback(() => {
    setDialog(null);
    void hostOperations.install(entry.hostId);
  }, [entry.hostId]);

  // Both run main's update path, so a different build is replaced under the same work check as an update.
  const replace = useCallback(
    async (action: ReplaceAction, force: boolean) => {
      setDialog(action);
      await hostOperations.update(entry.hostId, force, action === 'update' ? 'update' : 'install');
      if (hostOperations.get(entry.hostId).status !== 'needsConfirmation') setDialog(null);
    },
    [entry.hostId]
  );

  const uninstall = useCallback(
    async (force: boolean) => {
      await hostOperations.uninstall(entry.hostId, force);
      if (hostOperations.get(entry.hostId).status !== 'needsConfirmation') setDialog(null);
    },
    [entry.hostId]
  );

  const run = (action: HostAction) => {
    const { hostId } = entry;
    switch (action) {
      case 'connect':
        return void hostCommands.connect(hostId);
      case 'reconnect':
        return void hostCommands.reconnect(hostId, entry.state.status === 'connected');
      case 'disconnect':
        return void hostCommands.disconnect(hostId);
      case 'install':
        return consented ? install() : setDialog('consent');
      case 'update':
      case 'installDesktopBuild':
        return void replace(action, false);
      case 'signIn':
        return setDialog('signIn');
      case 'signInApp':
        return void hostCommands.signInApp(hostId);
      case 'reviewHostKey':
        return setDialog('hostKey');
      case 'uninstall':
        return setDialog('uninstall');
      case 'remove':
        return setDialog('remove');
      default:
        return unreachable(action);
    }
  };

  const actions = hostActions(entry, desktopVersion).filter(action => !allowed || allowed.includes(action));
  // Only this dialog's own refusal: an update parked from another surface must not be forced here.
  const uninstallPending = operation.status === 'needsConfirmation' && operation.kind === 'uninstall';
  const dialogs = (
    <>
      {dialog === 'consent' && (
        <InstallConsentDialog label={entry.label} onConfirm={install} onCancel={() => setDialog(null)} />
      )}
      {dialog === 'remove' && (
        <RemoveConfirmDialog
          label={entry.label}
          onConfirm={() => {
            setDialog(null);
            void hostCommands.remove(entry.hostId);
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'uninstall' && (
        <UninstallConfirmDialog
          label={entry.label}
          work={uninstallPending ? operation.work : null}
          busy={operation.status === 'running' && operation.kind === 'uninstall'}
          blocked={operation.status === 'running' && operation.kind !== 'uninstall'}
          onConfirm={() => void uninstall(uninstallPending)}
          onCancel={() => {
            if (uninstallPending) hostOperations.dismiss(entry.hostId);
            setDialog(null);
          }}
        />
      )}
      {dialog === 'signIn' && <HostSignInSheet entry={entry} onClose={() => setDialog(null)} />}
      {dialog === 'hostKey' && <SavedHostKeyReview hostId={entry.hostId} onClose={() => setDialog(null)} />}
      {(dialog === 'update' || dialog === 'installDesktopBuild') &&
        operation.status === 'needsConfirmation' &&
        operation.kind !== 'uninstall' && (
          <UpdateConfirmDialog
            label={entry.label}
            work={operation.work}
            action={dialog}
            onConfirm={() => void replace(dialog, true)}
            onCancel={() => {
              hostOperations.dismiss(entry.hostId);
              setDialog(null);
            }}
          />
        )}
    </>
  );
  return {
    actions,
    primary: primaryHostAction(entry.state, actions),
    busy: operation.status === 'running',
    error,
    run,
    dialogs,
  };
}

export function HostActionButtons({
  controller,
  size = 'sm',
  testIdPrefix = 'host-action',
}: {
  controller: HostActionsController;
  size?: 'sm' | 'md';
  testIdPrefix?: string;
}) {
  const { actions, primary, busy, error, run } = controller;
  return (
    <>
      {/* The running install or update shows its own progress beside these, so none of them is offered meanwhile. */}
      {!busy && (
        <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
          {actions.map(action => (
            <Button
              key={action}
              size={size}
              variant={action === primary ? 'solid' : 'outlined'}
              color={action === 'remove' || action === 'uninstall' ? 'danger' : 'primary'}
              onClick={() => run(action)}
              data-primary={action === primary || undefined}
              data-testid={`${testIdPrefix}-${action}-btn`}
            >
              {ACTION_LABEL[action]}
            </Button>
          ))}
        </Stack>
      )}
      {error && (
        <Alert color="danger" size="sm" sx={{ mt: 0.75 }} data-testid={`${testIdPrefix}-error`}>
          {error}
        </Alert>
      )}
    </>
  );
}

/** The action buttons and their dialogs together, for a surface that is not a popup. */
export function HostActions({
  entry,
  allowed,
  size,
  testIdPrefix,
}: {
  entry: HostEntry;
  allowed?: readonly HostAction[];
  size?: 'sm' | 'md';
  testIdPrefix?: string;
}) {
  const controller = useHostActions(entry, allowed);
  return (
    <>
      <HostActionButtons controller={controller} size={size} testIdPrefix={testIdPrefix} />
      {controller.dialogs}
    </>
  );
}
