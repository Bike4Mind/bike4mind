import { useNavigate } from '@tanstack/react-router';
import { Box, Button, Stack, Typography } from '@mui/joy';
import { UNKNOWN_COUNTRY, type AnalyticsByCountry, type CountryRow } from '@client/app/utils/analyticsByCountry';
import { DataTable, LoadingState, SectionCard, type DataColumn } from '../shared';
import { formatCount, formatPercent } from '../Analytics/analyticsFormat';
import { CountryMap } from '../Analytics/ByCountry/CountryMap';
import { countryName, formatSignedCount } from '../Analytics/ByCountry/countryFormat';
import { ANALYTICS_BY_COUNTRY_ANCHOR } from '../Analytics/analyticsTabSearch';
import { ADMIN_ANALYTICS_TAB_SLUG, adminSearchForTab, usersCountrySearch, type AdminSearch } from '../adminTabParams';
import type { DashboardRange } from './dashboardRange';
import { countryValues, MIN_MAP_KNOWN_SHARE, shouldShowCountryMap, topCountries } from './whereUsersAre';

type QueryState<T> = { data: T | undefined; isLoading: boolean; isError: boolean; refetch: () => unknown };

const COLUMNS: DataColumn<CountryRow>[] = [
  { id: 'country', label: 'Country', render: row => <Typography noWrap>{countryName(row.country)}</Typography> },
  { id: 'value', label: 'Users', numeric: true, width: '5rem', render: row => formatCount(row.value) },
  {
    id: 'change',
    label: 'Change',
    numeric: true,
    width: '4.5rem',
    render: row => formatSignedCount(row.previous === null ? null : row.value - row.previous),
  },
];

function CardBody({
  data,
  onRetry,
  onSelectCountry,
}: {
  data: AnalyticsByCountry;
  onRetry: () => void;
  onSelectCountry: (country: string) => void;
}) {
  if (data.total === null) {
    return (
      <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid="admin-dashboard-countries-missing">
        No country counts for this range yet.
      </Typography>
    );
  }
  const rows = topCountries(data);
  const values = countryValues(data.countries.filter(row => row.country !== UNKNOWN_COUNTRY));
  const showMap = shouldShowCountryMap(data.knownShare);
  return (
    <Stack gap={1.5}>
      {showMap ? (
        <Box sx={{ width: '100%', maxWidth: 420, mx: 'auto' }}>
          <CountryMap
            values={values}
            max={rows[0]?.value ?? 0}
            label="Active users by country"
            formatValue={formatCount}
            testId="admin-dashboard-countries-map"
            onSelectCountry={onSelectCountry}
          />
        </Box>
      ) : (
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid="admin-dashboard-countries-no-map">
          {`No map: under ${Math.round(MIN_MAP_KNOWN_SHARE * 100)}% of active users have a known country.`}
        </Typography>
      )}
      <DataTable
        rows={rows}
        columns={COLUMNS}
        getRowId={row => row.country}
        label="Top countries by active users"
        pagination={false}
        minWidth="16rem"
        empty="No known countries yet."
        onRetry={onRetry}
        onRowActivate={row => onSelectCountry(row.country)}
        rowTestId={row => `admin-dashboard-countries-row-${row.country}`}
        testId="admin-dashboard-countries-table"
      />
      <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid="admin-dashboard-countries-unknown">
        {`Unknown: ${formatPercent(data.unknown.share)} of ${formatCount(data.total)} active users (28 days).`}
      </Typography>
    </Stack>
  );
}

/** Dashboard "Where users are": top countries by active users, linking to Analytics > By country. */
export function WhereUsersAreCard({
  byCountry,
  range,
}: {
  byCountry: QueryState<AnalyticsByCountry>;
  range: DashboardRange;
}) {
  const navigate = useNavigate();
  const seeAll = () =>
    void navigate({
      to: '/admin',
      search: (previous: AdminSearch) => ({ ...adminSearchForTab(previous, ADMIN_ANALYTICS_TAB_SLUG), range }),
      hash: ANALYTICS_BY_COUNTRY_ANCHOR,
    });
  const openCountry = (country: string) =>
    void navigate({
      to: '/admin',
      search: (previous: AdminSearch) => usersCountrySearch(previous, country),
    });

  let body;
  if (byCountry.isLoading) body = <LoadingState label="Loading countries" />;
  else if (byCountry.isError || !byCountry.data) {
    body = (
      <Stack direction="row" gap={1} alignItems="center">
        <Typography level="body-sm" color="warning">
          Countries could not be loaded.
        </Typography>
        <Button size="sm" variant="plain" onClick={() => void byCountry.refetch()}>
          Retry
        </Button>
      </Stack>
    );
  } else
    body = <CardBody data={byCountry.data} onRetry={() => void byCountry.refetch()} onSelectCountry={openCountry} />;

  return (
    <SectionCard
      title="Where users are"
      body="custom"
      data-testid="admin-dashboard-countries"
      action={
        <Button size="sm" variant="plain" onClick={seeAll} data-testid="admin-dashboard-countries-see-all-btn">
          See all countries
        </Button>
      }
    >
      <Box sx={{ p: 2 }}>{body}</Box>
    </SectionCard>
  );
}
