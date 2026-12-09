import { Alert, Button, Stack, Typography } from '@mui/joy';
import {
  useAcceptLakeGrantOffer,
  useAnswerLakeGrantNotice,
  useDeclineLakeGrantOffer,
  useOwnLakeGrantOffers,
} from '@client/app/hooks/data/dataLakes';

/**
 * The recipient's pending access offers from lakes outside their organizations, and a one-time
 * notice for each such grant they already hold without having agreed to it. Renders nothing when
 * there is neither. The curator copy is stated before the button because that role lets the lake's
 * instructions enter the recipient's chats.
 */
export default function LakeGrantOffersBanner() {
  const { data, isError, isFetching, refetch } = useOwnLakeGrantOffers();
  const accept = useAcceptLakeGrantOffer();
  const decline = useDeclineLakeGrantOffer();
  const answer = useAnswerLakeGrantNotice();

  const offers = data?.offers ?? [];
  const notices = data?.notices ?? [];
  if (!isError && offers.length === 0 && notices.length === 0) return null;

  return (
    <Stack gap={1} sx={{ mb: 1.5 }} data-testid="lake-grant-offers-banner">
      {isError && (
        <Alert color="warning" variant="soft" data-testid="lake-grant-offers-error">
          <Typography level="body-sm">Could not load access offers. Try again.</Typography>
          <Button
            size="sm"
            variant="outlined"
            color="warning"
            loading={isFetching}
            onClick={() => {
              void refetch();
            }}
          >
            Retry
          </Button>
        </Alert>
      )}
      {offers.map(offer => (
        <Alert key={offer.id} color="primary" variant="soft" data-testid={`lake-grant-offer-${offer.id}`}>
          <Stack gap={0.75} sx={{ width: '100%' }}>
            <Typography level="body-sm">
              <strong>{offer.offeredByName ?? 'Someone'}</strong> has offered you {offer.role} access to{' '}
              <strong>{offer.lakeName}</strong>.
              {offer.role === 'curator'
                ? " As a curator you can manage it, and the lake's instructions can enter your chats when you use it."
                : ''}
              {` The offer expires ${new Date(offer.expiresAt).toLocaleDateString()}.`}
            </Typography>
            <Stack direction="row" gap={1}>
              <Button
                size="sm"
                loading={accept.isPending && accept.variables?.offerId === offer.id}
                onClick={() => accept.mutate({ offerId: offer.id })}
                data-testid="lake-grant-offer-accept-btn"
              >
                Accept
              </Button>
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                loading={decline.isPending && decline.variables?.offerId === offer.id}
                onClick={() => decline.mutate({ offerId: offer.id })}
                data-testid="lake-grant-offer-decline-btn"
              >
                Decline
              </Button>
            </Stack>
          </Stack>
        </Alert>
      ))}
      {notices.map(notice => (
        <Alert
          key={notice.dataLakeId}
          color="neutral"
          variant="soft"
          data-testid={`lake-grant-notice-${notice.dataLakeId}`}
        >
          <Stack gap={0.75} sx={{ width: '100%' }}>
            <Typography level="body-sm">
              {notice.grantedByName ? <strong>{notice.grantedByName}</strong> : 'Someone'} gave you {notice.role} access
              to <strong>{notice.lakeName}</strong>, a data lake outside your organizations. You can keep it or leave.
            </Typography>
            <Stack direction="row" gap={1}>
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                loading={
                  answer.isPending &&
                  answer.variables?.dataLakeId === notice.dataLakeId &&
                  answer.variables?.answer === 'keep'
                }
                onClick={() => answer.mutate({ dataLakeId: notice.dataLakeId, answer: 'keep' })}
                data-testid="lake-grant-notice-keep-btn"
              >
                Keep access
              </Button>
              <Button
                size="sm"
                variant="plain"
                color="danger"
                loading={
                  answer.isPending &&
                  answer.variables?.dataLakeId === notice.dataLakeId &&
                  answer.variables?.answer === 'leave'
                }
                onClick={() => answer.mutate({ dataLakeId: notice.dataLakeId, answer: 'leave' })}
                data-testid="lake-grant-notice-leave-btn"
              >
                Leave
              </Button>
            </Stack>
          </Stack>
        </Alert>
      ))}
    </Stack>
  );
}
