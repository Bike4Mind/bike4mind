import CheckBoxIcon from '@mui/icons-material/CheckBox';
import CheckBoxOutlineBlankIcon from '@mui/icons-material/CheckBoxOutlineBlank';
import {
  useLakeDigestSubscriptions,
  useSubscribeLakeDigest,
  useUnsubscribeLakeDigest,
} from '@client/app/hooks/data/dataLakes';
import { RowActionsMenu, RowMenuItem } from '@client/app/components/datalake/rowActionsMenu';

/** The lake page's More menu: one toggle for the daily digest email. Render it only while EnableLakeDigest is on. */
export default function LakeDigestMenu({ lakeId, lakeName }: { lakeId: string; lakeName: string }) {
  const subscriptions = useLakeDigestSubscriptions();
  const subscribe = useSubscribeLakeDigest();
  const unsubscribe = useUnsubscribeLakeDigest();
  const subscribed = !!subscriptions.data?.some(row => row.dataLakeId === lakeId);

  return (
    <RowActionsMenu testId="lake-page-more-menu" ariaLabel={`More options for ${lakeName}`}>
      <RowMenuItem
        testId="lake-page-digest-toggle"
        icon={subscribed ? <CheckBoxIcon sx={{ fontSize: 16 }} /> : <CheckBoxOutlineBlankIcon sx={{ fontSize: 16 }} />}
        label="Email me a daily digest"
        checked={subscribed}
        onClick={() =>
          subscribed
            ? unsubscribe.mutate({ id: lakeId, name: lakeName })
            : subscribe.mutate({ id: lakeId, name: lakeName })
        }
      />
    </RowActionsMenu>
  );
}
