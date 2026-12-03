import { FC } from 'react';
import { useParams } from '@tanstack/react-router';
import ListingDetail from '@client/app/components/SkillMarket/ListingDetail';

const SkillListingPage: FC = () => {
  const { listingId } = useParams({ strict: false }) as { listingId: string };
  return <ListingDetail listingId={listingId} />;
};

export default SkillListingPage;
