import { useState } from 'react';
import { Box, Button, Card, Chip, IconButton, Input, Modal, ModalDialog, Skeleton, Stack, Typography } from '@mui/joy';
import SearchIcon from '@mui/icons-material/Search';
import CloseIcon from '@mui/icons-material/Close';
import PersonOutlineIcon from '@mui/icons-material/PersonOutline';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import PeopleOutlineIcon from '@mui/icons-material/PeopleOutline';
import UpdateIcon from '@mui/icons-material/Update';
import VerifiedOutlinedIcon from '@mui/icons-material/VerifiedOutlined';
import type { DataLakeOrigin, PublicDataLakeSummary } from '@bike4mind/common';
import { useBrowsePublicDataLakes } from '@client/app/hooks/data/dataLakes';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import { useFeatureFlags } from '@client/app/hooks/useAdminSettingsCache';
import OpenLakePageLink from './lakePage/OpenLakePageLink';
import DataLakeViewer from './DataLakeViewer';
import { DataLakeIcon } from '@client/app/components/datalake/dataLakeBranding';
import DataLakeEmptyState from '@client/app/components/datalake/DataLakeEmptyState';
import LakeFollowButton from '@client/app/components/datalake/LakeFollowButton';

/** Below this the count is mostly migration-seeded read history, so it says little about interest. */
export const MIN_SHOWN_FOLLOWER_COUNT = 3;

const META_CHIP_SX = { fontSize: '10px' } as const;

function formatUpdated(value: PublicDataLakeSummary['lastUpdatedAt']): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return `Updated ${date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`;
}

/**
 * Discover surface: browse public data lakes shared by anyone across the app. Opening a card
 * previews the lake's files via the shared read-only DataLakeViewer. While EnableLakeFollow is on,
 * each card can be followed, which adds the lake to the caller's list and unscoped retrieval.
 * Search matches name/description; "Load more" pages by fixed-size offset (accumulated by the
 * hook), so it never grows the request past the route's max-limit cap.
 */
export default function DataLakeDiscoverPanel() {
  const { value: search, debouncedValue: debouncedSearch, setValue: setSearch } = useDebounceValue('', 300);
  const { EnableLakeFollow: followEnabled } = useFeatureFlags(['EnableLakeFollow']);
  const [viewingLake, setViewingLake] = useState<{
    id: string;
    name: string;
    tagPrefix: string;
    origin?: DataLakeOrigin;
  } | null>(null);

  const { data, isLoading, isFetchingNextPage, isError, fetchNextPage, hasNextPage } =
    useBrowsePublicDataLakes(debouncedSearch);
  const lakes = data?.pages.flatMap(page => page.data) ?? [];
  const total = data?.pages[0]?.total ?? 0;

  return (
    <Box data-testid="datalake-discover-panel">
      {/* The mode has to name itself: the sidebar keeps listing the user's OWN lakes, so without
          this the right pane silently becomes a different, cross-app data set. */}
      <Box sx={{ mb: 2 }}>
        <Typography level="title-sm" data-testid="datalake-discover-title">
          Discover public data lakes
        </Typography>
        <Typography level="body-xs" color="neutral" sx={{ mt: 0.5 }} data-testid="datalake-discover-subtitle">
          {followEnabled
            ? 'Find public lakes to follow. Following adds a lake to your list and lets the assistant use it.'
            : 'Public lakes are readable by everyone and can ground your answers.'}
        </Typography>
      </Box>

      <Input
        size="sm"
        placeholder="Search public data lakes"
        value={search}
        onChange={e => setSearch(e.target.value)}
        startDecorator={<SearchIcon sx={{ fontSize: 18 }} />}
        endDecorator={
          search ? (
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Clear search"
              data-testid="datalake-discover-clear"
              onClick={() => setSearch('')}
            >
              <CloseIcon sx={{ fontSize: 16 }} />
            </IconButton>
          ) : null
        }
        data-testid="datalake-discover-search"
        sx={{ mb: 2 }}
      />

      {isError ? (
        <Box sx={{ textAlign: 'center', py: 4 }} data-testid="datalake-discover-error">
          <Typography level="body-sm" color="danger">
            Couldn’t load public data lakes. Try again in a moment.
          </Typography>
        </Box>
      ) : isLoading ? (
        <Stack gap={1}>
          {[1, 2, 3].map(i => (
            <Skeleton key={i} variant="rectangular" height={84} sx={{ borderRadius: 'md' }} />
          ))}
        </Stack>
      ) : lakes.length === 0 ? (
        <DataLakeEmptyState
          icon={<DataLakeIcon sx={{ fontSize: 18, color: 'text.tertiary' }} />}
          title={debouncedSearch ? 'No matches' : 'No public data lakes yet'}
          // py because this sits in the scroll flow under the header, not in a pane it can fill.
          sx={{ py: 6 }}
          data-testid="datalake-discover-empty"
        >
          {debouncedSearch ? (
            <>
              Nothing public matches &quot;{debouncedSearch}&quot;.
              <br /> Try a shorter or different term.
            </>
          ) : (
            <>
              Once someone makes a lake public,
              <br /> it shows up here for everyone to browse.
            </>
          )}
        </DataLakeEmptyState>
      ) : (
        <>
          <Typography level="body-xs" color="neutral" sx={{ mb: 1 }} data-testid="datalake-discover-count">
            Showing {lakes.length} of {total}
          </Typography>
          <Stack gap={1}>
            {lakes.map(lake => (
              <DiscoverCard
                key={lake.id}
                lake={lake}
                followEnabled={followEnabled}
                onOpen={() =>
                  setViewingLake({ id: lake.id, name: lake.name, tagPrefix: lake.fileTagPrefix, origin: lake.origin })
                }
              />
            ))}
          </Stack>

          {hasNextPage && (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              fullWidth
              loading={isFetchingNextPage}
              onClick={() => fetchNextPage()}
              data-testid="datalake-discover-load-more"
              sx={{ mt: 1 }}
            >
              Load more
            </Button>
          )}
        </>
      )}

      {/* Read-only preview: canManage is never passed, so no management affordances render. */}
      <Modal open={!!viewingLake} onClose={() => setViewingLake(null)}>
        <ModalDialog
          sx={{
            width: { xs: '95%', md: '80%', lg: '72rem' },
            maxWidth: '72rem',
            height: '80vh',
            p: 0,
            overflow: 'hidden',
          }}
        >
          {viewingLake && (
            <DataLakeViewer
              dataLakeId={viewingLake.id}
              dataLakeName={viewingLake.name}
              tagPrefix={viewingLake.tagPrefix}
              origin={viewingLake.origin}
              canManage={false}
              onClose={() => setViewingLake(null)}
            />
          )}
        </ModalDialog>
      </Modal>
    </Box>
  );
}

export function DiscoverCard({
  lake,
  followEnabled,
  onOpen,
}: {
  lake: PublicDataLakeSummary;
  followEnabled: boolean;
  onOpen: () => void;
}) {
  const updated = formatUpdated(lake.lastUpdatedAt);
  const followerCount = lake.followerCount ?? 0;
  const showFollow = followEnabled && !lake.isOwn && typeof lake.isFollowed === 'boolean';
  const trustedSites = lake.trustedSites ?? [];

  return (
    <Card
      variant="outlined"
      data-testid={`datalake-discover-card-${lake.id}`}
      sx={{ p: 1.5, cursor: 'pointer', '&:hover': { borderColor: 'primary.300' } }}
      onClick={onOpen}
    >
      <Stack direction="row" alignItems="flex-start" gap={1.5}>
        <DataLakeIcon sx={{ fontSize: 20, color: 'primary.400', mt: 0.25, flexShrink: 0 }} />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          {/* Wraps so the Follow button drops under the name at phone width instead of crushing it. */}
          <Stack direction="row" alignItems="center" gap={0.75} flexWrap="wrap" rowGap={0.5}>
            <Stack direction="row" alignItems="center" gap={0.75} sx={{ flex: '1 1 160px', minWidth: 0 }}>
              <Typography level="title-sm" noWrap data-testid={`datalake-discover-name-${lake.id}`}>
                {lake.name}
              </Typography>
              {lake.isOwn && (
                <Chip size="sm" variant="soft" color="success" sx={META_CHIP_SX}>
                  Owned by you
                </Chip>
              )}
            </Stack>
            {showFollow && <LakeFollowButton lakeId={lake.id} lakeName={lake.name} isFollowed={!!lake.isFollowed} />}
            <OpenLakePageLink lakeId={lake.id} testId={`datalake-discover-open-page-${lake.id}`} />
          </Stack>
          <Typography
            level="body-xs"
            color="neutral"
            data-testid={`datalake-discover-description-${lake.id}`}
            sx={{
              mt: 0.25,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
              ...(lake.description ? {} : { fontStyle: 'italic' }),
            }}
          >
            {lake.description || 'No description yet.'}
          </Typography>
          {trustedSites.length > 0 && (
            <Typography
              level="body-xs"
              color="neutral"
              startDecorator={<VerifiedOutlinedIcon sx={{ fontSize: 12 }} />}
              data-testid={`datalake-discover-trusted-${lake.id}`}
              sx={{ mt: 0.5, overflowWrap: 'anywhere' }}
            >
              Trusted sites: {trustedSites.join(', ')}
            </Typography>
          )}
          <Stack direction="row" gap={0.5} flexWrap="wrap" sx={{ mt: 0.5 }}>
            {lake.ownerDisplayName && !lake.isOwn && (
              <Chip
                size="sm"
                variant="plain"
                color="neutral"
                startDecorator={<PersonOutlineIcon sx={{ fontSize: 12 }} />}
                sx={META_CHIP_SX}
                data-testid={`datalake-discover-owner-${lake.id}`}
              >
                {lake.ownerDisplayName}
              </Chip>
            )}
            {updated && (
              <Chip
                size="sm"
                variant="plain"
                color="neutral"
                startDecorator={<UpdateIcon sx={{ fontSize: 12 }} />}
                sx={META_CHIP_SX}
                data-testid={`datalake-discover-updated-${lake.id}`}
              >
                {updated}
              </Chip>
            )}
            <Chip
              size="sm"
              variant="plain"
              color="neutral"
              startDecorator={<DescriptionOutlinedIcon sx={{ fontSize: 12 }} />}
              sx={META_CHIP_SX}
              data-testid={`datalake-discover-files-${lake.id}`}
            >
              {lake.fileCount} {lake.fileCount === 1 ? 'file' : 'files'}
            </Chip>
            {followEnabled && followerCount >= MIN_SHOWN_FOLLOWER_COUNT && (
              <Chip
                size="sm"
                variant="plain"
                color="neutral"
                startDecorator={<PeopleOutlineIcon sx={{ fontSize: 12 }} />}
                sx={META_CHIP_SX}
                data-testid={`datalake-discover-followers-${lake.id}`}
              >
                {followerCount} followers
              </Chip>
            )}
          </Stack>
        </Box>
      </Stack>
    </Card>
  );
}
