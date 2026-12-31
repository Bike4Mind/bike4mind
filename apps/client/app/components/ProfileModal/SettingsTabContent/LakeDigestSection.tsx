import { Box, Button, CircularProgress, Option, Select, Typography } from '@mui/joy';
import { LAKE_DIGEST_CADENCES } from '@bike4mind/common';
import { LAKE_DIGEST_CADENCE_LABEL } from '@client/app/components/DataLakeWizard/lakePage/LakeDigestConfirm';
import SectionContainer from '@client/app/components/ProfileModal/SectionContainer';
import { cardSurfaceSx } from '@client/app/components/ProfileModal/settingsStyles';
import {
  useLakeDigestSubscriptions,
  useSubscribeLakeDigest,
  useUnsubscribeLakeDigest,
} from '@client/app/hooks/data/dataLakes';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { useFeatureFlags } from '@client/app/hooks/useAdminSettingsCache';

const NO_ACCESS_LABEL = 'A lake that is archived or no longer available to you';

/** The lake digests the user subscribed to, each with a cadence select and removable. Renders nothing while EnableLakeDigest is off. */
const LakeDigestSection = () => {
  const { EnableDataLakes: lakesEnabled, EnableLakeDigest: digestEnabled } = useFeatureFlags([
    'EnableDataLakes',
    'EnableLakeDigest',
  ]);
  const enabled = lakesEnabled && digestEnabled;
  const subscriptions = useLakeDigestSubscriptions(enabled);
  const unsubscribe = useUnsubscribeLakeDigest();
  const subscribe = useSubscribeLakeDigest();
  const impersonating = useAccessToken(s => s.impersonating);

  if (!enabled || impersonating) return null;

  const rows = subscriptions.data ?? [];

  return (
    <SectionContainer
      title="Lake digests"
      subtitle="Lakes you get a daily or weekly email about when new files arrive. Turn one on from a lake's More menu."
    >
      {subscriptions.isPending ? (
        <CircularProgress size="sm" data-testid="settings-lake-digest-loading" />
      ) : subscriptions.isError ? (
        <Typography level="body-sm" color="danger" data-testid="settings-lake-digest-error">
          Could not load your lake digests.
        </Typography>
      ) : rows.length === 0 ? (
        <Typography level="body-sm" data-testid="settings-lake-digest-empty">
          You are not subscribed to any lake digests.
        </Typography>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: '12px' }} data-testid="settings-lake-digest-list">
          {rows.map(row => (
            <Box
              key={row.dataLakeId}
              data-testid={`settings-lake-digest-row-${row.dataLakeId}`}
              sx={theme => ({
                ...cardSurfaceSx(theme),
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '12px',
              })}
            >
              <Typography level="title-md" sx={{ fontSize: '16px', fontWeight: 500, flex: 1, minWidth: 0 }}>
                {row.name ?? NO_ACCESS_LABEL}
              </Typography>
              <Select
                size="sm"
                value={row.cadence}
                disabled={row.name === null || (subscribe.isPending && subscribe.variables?.id === row.dataLakeId)}
                onChange={(_event, value) => {
                  if (value && value !== row.cadence) {
                    subscribe.mutate({ id: row.dataLakeId, name: row.name ?? undefined, cadence: value });
                  }
                }}
                slotProps={{
                  button: {
                    'data-testid': `settings-lake-digest-cadence-${row.dataLakeId}`,
                    'aria-label': `Digest frequency for ${row.name ?? NO_ACCESS_LABEL}`,
                  },
                }}
                sx={{ minWidth: '7rem' }}
              >
                {LAKE_DIGEST_CADENCES.map(option => (
                  <Option key={option} value={option} data-testid={`settings-lake-digest-cadence-option-${option}`}>
                    {LAKE_DIGEST_CADENCE_LABEL[option]}
                  </Option>
                ))}
              </Select>
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                loading={unsubscribe.isPending && unsubscribe.variables?.id === row.dataLakeId}
                data-testid={`settings-lake-digest-remove-${row.dataLakeId}`}
                onClick={() => unsubscribe.mutate({ id: row.dataLakeId, name: row.name ?? undefined })}
              >
                Remove
              </Button>
            </Box>
          ))}
        </Box>
      )}
    </SectionContainer>
  );
};

export default LakeDigestSection;
