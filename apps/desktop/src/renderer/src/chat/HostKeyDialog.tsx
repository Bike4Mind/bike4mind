import { useEffect, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import LinearProgress from '@mui/joy/LinearProgress';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { HostKeyOffer } from '@shared/hostConnection';
import { HOST_KEY_OUTSIDE_STEP } from '../host/hostPresentation';
import { CopyMessageButton } from './CopyMessageButton';
import { ipcErrorDetail } from './ipcErrorDetail';

const TEST_ID = 'host-key-dialog';

function KeyDetails({ offer }: { offer: HostKeyOffer }) {
  return (
    <Stack spacing={0.75} sx={{ mt: 1.5 }}>
      <Typography level="body-sm" data-testid={`${TEST_ID}-host`}>
        Machine: <strong>{offer.host}</strong>
        {offer.port === 22 ? '' : `, port ${offer.port}`}
      </Typography>
      <Typography level="body-sm" data-testid={`${TEST_ID}-key-type`}>
        Key type: {offer.keyType}
      </Typography>
      <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
        <Typography
          level="body-sm"
          sx={{ fontFamily: 'monospace', wordBreak: 'break-all', minWidth: 0 }}
          data-testid={`${TEST_ID}-fingerprint`}
        >
          {offer.fingerprint}
        </Typography>
        <CopyMessageButton text={offer.fingerprint} label="Copy fingerprint" testId={`${TEST_ID}-copy-btn`} />
      </Stack>
    </Stack>
  );
}

/**
 * Asks the user to check a machine's host key before Desktop trusts it, for a machine being added
 * and for a saved one alike. Nothing is trusted until Trust is clicked, and Trust is never the
 * focused button: Enter or Escape on open cancels. `offer` is null while the key is still being
 * read, `readError` says why it could not be.
 */
export function HostKeyDialog({
  offer,
  readError = null,
  onTrust,
  onCancel,
}: {
  offer: HostKeyOffer | null;
  readError?: string | null;
  /** Main checks the machine presents this key and records it; a rejection is shown here. */
  onTrust: (offer: HostKeyOffer) => Promise<void>;
  onCancel: () => void;
}) {
  const [trusting, setTrusting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trust = async () => {
    if (!offer || trusting) return;
    setTrusting(true);
    setError(null);
    try {
      await onTrust(offer);
    } catch (failure) {
      setError(ipcErrorDetail(failure));
    } finally {
      setTrusting(false);
    }
  };

  return (
    <Modal open onClose={trusting ? undefined : onCancel} data-testid={TEST_ID}>
      <ModalDialog size="md" sx={{ width: 540, maxWidth: 'calc(100vw - 32px)' }} aria-describedby={`${TEST_ID}-why`}>
        <DialogTitle>Check this machine&apos;s host key</DialogTitle>
        <DialogContent>
          <Typography level="body-sm" id={`${TEST_ID}-why`}>
            Desktop has not connected to this machine before. A host key proves you reached the right machine, so
            compare this fingerprint with the one its owner or administrator gives you.
          </Typography>
          {offer && <KeyDetails offer={offer} />}
          {!offer && !readError && (
            <Stack spacing={0.5} sx={{ mt: 1.5 }} role="status" data-testid={`${TEST_ID}-reading`}>
              <Typography level="body-xs">Reading the host key...</Typography>
              <LinearProgress size="sm" aria-label="Reading the host key" />
            </Stack>
          )}
          {offer && (
            <Typography level="body-sm" sx={{ mt: 1.5 }}>
              Trust it only if they match. Desktop keeps the key in its own list, not in your ~/.ssh/known_hosts, and
              refuses this machine if its key ever changes. Removing the machine forgets the key, and adding it again
              asks again.
            </Typography>
          )}
          {(readError ?? error) && (
            <Alert color="danger" size="sm" sx={{ mt: 1.5 }} role="alert" data-testid={`${TEST_ID}-error`}>
              {readError ?? error}
            </Alert>
          )}
          {readError && (
            <Typography level="body-sm" sx={{ mt: 1 }} data-testid={`${TEST_ID}-outside-step`}>
              {HOST_KEY_OUTSIDE_STEP}
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          {offer && (
            <Button loading={trusting} onClick={() => void trust()} data-testid={`${TEST_ID}-trust-btn`}>
              Trust
            </Button>
          )}
          <Button
            variant="plain"
            color="neutral"
            autoFocus
            disabled={trusting}
            onClick={onCancel}
            data-testid={`${TEST_ID}-cancel-btn`}
          >
            {readError ? 'Close' : 'Cancel'}
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

/** The host key review of a saved host whose connection stopped at an unknown key. */
export function SavedHostKeyReview({ hostId, onClose }: { hostId: string; onClose: () => void }) {
  const [offer, setOffer] = useState<HostKeyOffer | null>(null);
  const [readError, setReadError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    window.b4m.host
      .reviewSshHostKey(hostId)
      .then(next => live && setOffer(next))
      .catch((failure: unknown) => live && setReadError(ipcErrorDetail(failure)));
    return () => {
      live = false;
    };
  }, [hostId]);

  return (
    <HostKeyDialog
      offer={offer}
      readError={readError}
      onTrust={async next => {
        await window.b4m.host.trustSshHostKey(hostId, next.fingerprint);
        onClose();
      }}
      onCancel={onClose}
    />
  );
}
