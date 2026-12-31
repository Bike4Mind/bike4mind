import { useState } from 'react';
import { Typography } from '@mui/joy';
import EmailOutlinedIcon from '@mui/icons-material/EmailOutlined';
import SwapHorizIcon from '@mui/icons-material/SwapHoriz';
import NotificationsOffOutlinedIcon from '@mui/icons-material/NotificationsOffOutlined';
import {
  useLakeDigestSubscriptions,
  useSubscribeLakeDigest,
  useUnsubscribeLakeDigest,
} from '@client/app/hooks/data/dataLakes';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { RowActionsMenu, RowMenuItem } from '@client/app/components/datalake/rowActionsMenu';
import { LAKE_DIGEST_CADENCE_LABEL, LakeDigestDialog } from './LakeDigestConfirm';

/**
 * The lake page's More menu for the digest email. Unsubscribed: one item that opens the cadence
 * choice. Subscribed: the current cadence, a switch to the other, and Turn off. Render it only
 * while EnableLakeDigest is on. Renders nothing until the subscriptions load, and while impersonating.
 */
export default function LakeDigestMenu({ lakeId, lakeName }: { lakeId: string; lakeName: string }) {
  const subscriptions = useLakeDigestSubscriptions();
  const subscribe = useSubscribeLakeDigest();
  const unsubscribe = useUnsubscribeLakeDigest();
  const impersonating = useAccessToken(s => s.impersonating);
  const [asking, setAsking] = useState(false);
  const row = subscriptions.data?.find(r => r.dataLakeId === lakeId);

  if (impersonating || !subscriptions.isSuccess) return null;

  const other = row?.cadence === 'weekly' ? 'daily' : 'weekly';

  return (
    <>
      <RowActionsMenu testId="lake-page-more-menu" ariaLabel={`More options for ${lakeName}`}>
        {row ? (
          [
            <Typography
              key="current"
              level="body-xs"
              data-testid="lake-page-digest-current"
              sx={{ px: 1, py: 0.5, color: 'text.tertiary' }}
            >
              Digest email: {LAKE_DIGEST_CADENCE_LABEL[row.cadence]}
            </Typography>,
            <RowMenuItem
              key="switch"
              testId="lake-page-digest-switch"
              icon={<SwapHorizIcon sx={{ fontSize: '1rem' }} />}
              label={`Switch to ${other}`}
              onClick={() => subscribe.mutate({ id: lakeId, name: lakeName, cadence: other })}
            />,
            <RowMenuItem
              key="toggle"
              testId="lake-page-digest-toggle"
              icon={<NotificationsOffOutlinedIcon sx={{ fontSize: '1rem' }} />}
              label="Turn off the digest"
              onClick={() => unsubscribe.mutate({ id: lakeId, name: lakeName })}
            />,
          ]
        ) : (
          <RowMenuItem
            testId="lake-page-digest-toggle"
            icon={<EmailOutlinedIcon sx={{ fontSize: '1rem' }} />}
            label="Email me a digest"
            onClick={() => setAsking(true)}
          />
        )}
      </RowActionsMenu>
      {asking && (
        <LakeDigestDialog
          lakeName={lakeName}
          onCancel={() => setAsking(false)}
          onTurnOn={cadence => {
            setAsking(false);
            subscribe.mutate({ id: lakeId, name: lakeName, cadence });
          }}
        />
      )}
    </>
  );
}
