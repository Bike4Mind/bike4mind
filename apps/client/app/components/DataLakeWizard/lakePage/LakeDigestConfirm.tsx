import { useEffect, useRef } from 'react';
import { Button, DialogActions, DialogContent, DialogTitle, Modal, ModalDialog } from '@mui/joy';
import { useLakeDigestSubscriptions, useSubscribeLakeDigest } from '@client/app/hooks/data/dataLakes';
import { useAccessToken } from '@client/app/hooks/useAccessToken';

/** Renders nothing and clears the `digest` deep link, for when the digest toggle is not available. */
export function LakeDigestLinkClear({ onDone }: { onDone: () => void }) {
  useEffect(() => {
    onDone();
  }, [onDone]);
  return null;
}

/**
 * The `?digest=on` deep link (from the unsubscribe email page): asks before subscribing, and only
 * when the More menu's toggle would render and the user is not already subscribed. Clears the link
 * in every outcome. Mount only while EnableLakeDigest is on and the lake can have a digest.
 */
export default function LakeDigestConfirm({
  lakeId,
  lakeName,
  onDone,
}: {
  lakeId: string;
  lakeName: string;
  onDone: () => void;
}) {
  const subscriptions = useLakeDigestSubscriptions();
  const subscribe = useSubscribeLakeDigest();
  const impersonating = useAccessToken(s => s.impersonating);
  const subscribed = !!subscriptions.data?.some(row => row.dataLakeId === lakeId);
  const unavailable = impersonating || subscriptions.isError || (subscriptions.isSuccess && subscribed);
  const doneRef = useRef(false);

  const finish = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone();
  };

  useEffect(() => {
    if (unavailable) finish();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- finish is idempotent via doneRef
  }, [unavailable]);

  if (unavailable || !subscriptions.isSuccess) return null;

  return (
    <Modal open onClose={finish} data-testid="lake-page-digest-confirm">
      <ModalDialog role="alertdialog" size="md">
        <DialogTitle>Turn the daily digest back on for {lakeName}?</DialogTitle>
        <DialogContent>You will get one email a day when this lake has new files.</DialogContent>
        <DialogActions>
          <Button
            data-testid="lake-page-digest-confirm-on-btn"
            onClick={() => {
              subscribe.mutate({ id: lakeId, name: lakeName });
              finish();
            }}
          >
            Turn on
          </Button>
          <Button variant="plain" color="neutral" data-testid="lake-page-digest-confirm-cancel-btn" onClick={finish}>
            Not now
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
