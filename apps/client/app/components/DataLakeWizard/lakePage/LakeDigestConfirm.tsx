import { useEffect, useRef, useState } from 'react';
import {
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormLabel,
  Modal,
  ModalDialog,
  Radio,
  RadioGroup,
} from '@mui/joy';
import { LAKE_DIGEST_CADENCES, type LakeDigestCadence } from '@bike4mind/common';
import { useLakeDigestSubscriptions, useSubscribeLakeDigest } from '@client/app/hooks/data/dataLakes';
import { useAccessToken } from '@client/app/hooks/useAccessToken';

/** Renders nothing and clears the `digest` deep link, for when the digest toggle is not available. */
export function LakeDigestLinkClear({ onDone }: { onDone: () => void }) {
  useEffect(() => {
    onDone();
  }, [onDone]);
  return null;
}

export const LAKE_DIGEST_CADENCE_LABEL: Record<LakeDigestCadence, string> = { daily: 'Daily', weekly: 'Weekly' };

/** The ask shared by the More menu and the deep link: a Daily or Weekly choice, Daily preselected. */
export function LakeDigestDialog({
  lakeName,
  onTurnOn,
  onCancel,
}: {
  lakeName: string;
  onTurnOn: (cadence: LakeDigestCadence) => void;
  onCancel: () => void;
}) {
  const [cadence, setCadence] = useState<LakeDigestCadence>('daily');
  return (
    <Modal open onClose={onCancel} data-testid="lake-page-digest-confirm">
      <ModalDialog role="alertdialog" size="md">
        <DialogTitle>Turn on the digest email for {lakeName}?</DialogTitle>
        <DialogContent>
          <FormControl>
            <FormLabel>How often?</FormLabel>
            <RadioGroup
              value={cadence}
              onChange={event => setCadence(event.target.value as LakeDigestCadence)}
              data-testid="lake-page-digest-cadence-group"
            >
              {LAKE_DIGEST_CADENCES.map(option => (
                <Radio
                  key={option}
                  value={option}
                  slotProps={{ input: { 'data-testid': `lake-page-digest-cadence-${option}` } }}
                  label={
                    option === 'daily'
                      ? 'Daily: one email a day when this lake has new files'
                      : 'Weekly: one email on Mondays covering the week'
                  }
                />
              ))}
            </RadioGroup>
          </FormControl>
        </DialogContent>
        <DialogActions>
          <Button data-testid="lake-page-digest-confirm-on-btn" onClick={() => onTurnOn(cadence)}>
            Turn on
          </Button>
          <Button variant="plain" color="neutral" data-testid="lake-page-digest-confirm-cancel-btn" onClick={onCancel}>
            Not now
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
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
    <LakeDigestDialog
      lakeName={lakeName}
      onCancel={finish}
      onTurnOn={cadence => {
        subscribe.mutate({ id: lakeId, name: lakeName, cadence });
        finish();
      }}
    />
  );
}
