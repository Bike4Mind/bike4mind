import { Typography } from '@mui/joy';
import { EMAIL_CATEGORY_LABELS, EmailCategory } from '@bike4mind/common';
import { type AudienceCensus, useAudienceCensus } from '@client/app/hooks/data/emailMarketing';
import { ErrorState, Fact, LoadingState, SectionCard } from '../shared';

const BUCKET_ROWS: ReadonlyArray<{ key: keyof AudienceCensus['buckets']; label: string }> = [
  { key: 'noEmail', label: 'No email address' },
  { key: 'banned', label: 'Banned' },
  { key: 'syntheticOrSystem', label: 'Synthetic, system or persona' },
  { key: 'internal', label: 'Internal staff' },
  { key: 'clientOrg', label: 'In an organization' },
  { key: 'neverLoggedIn', label: 'Never signed in' },
  { key: 'loggedIn', label: 'Signed in' },
];

const format = (count: number) => count.toLocaleString();

/** Read-only counts of who the user base is and how many a send to Active users would reach. */
export default function AudienceCensusCard({ category = EmailCategory.PRODUCT_UPDATE }: { category?: EmailCategory }) {
  const { data, isLoading, isError, refetch, isRefetching } = useAudienceCensus(category);

  if (isLoading) return <LoadingState label="Counting users" testId="census-card-loading" />;
  if (isError || !data) {
    return (
      <ErrorState message="Could not load the audience census." onRetry={() => refetch()} retrying={isRefetching} />
    );
  }

  return (
    <SectionCard title="Audience census" data-testid="census-card">
      {BUCKET_ROWS.map(({ key, label }) => (
        <Fact key={key} label={label} data-testid={`census-card-${key}`}>
          {format(data.buckets[key])}
        </Fact>
      ))}
      <Fact label="Total (users not deleted)" data-testid="census-card-total">
        <Typography fontWeight="lg">{format(data.total)}</Typography>
      </Fact>
      <Fact label="Active users segment" data-testid="census-card-active">
        {format(data.activeUsers)}
      </Fact>
      <Fact label={`Mailable (${EMAIL_CATEGORY_LABELS[category]})`} data-testid="census-card-mailable">
        <Typography fontWeight="lg" color="primary">
          {format(data.mailable)}
        </Typography>
      </Fact>
      <Typography level="body-xs" sx={{ gridColumn: '1 / -1', color: 'admin.inkMuted' }}>
        Each user is counted once, in the first row that applies. Mailable is the Active users segment minus anyone
        unsubscribed from this category or from all email.
      </Typography>
    </SectionCard>
  );
}
