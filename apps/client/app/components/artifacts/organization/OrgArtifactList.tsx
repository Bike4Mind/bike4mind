import React, { useState } from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import { Alert, Box, Button, Link, Sheet, Skeleton, Typography } from '@mui/joy';
import { toast } from 'sonner';
import type { OrgArtifactSummary } from '@bike4mind/common';
import { useOrgArtifactList, useOrgArtifactMutations } from '@client/app/hooks/data/orgArtifacts';
import { formatRelativeDate } from '@client/app/components/artifacts/library/artifactLibraryFormat';
import { apiErrorMessage } from '@client/app/components/artifacts/library/ArtifactManageAccessModal';

/** The library's Organization segment: copies the caller can open, and the deleted ones they can restore. */
export function OrgArtifactList() {
  const [showDeleted, setShowDeleted] = useState(false);
  const { items, isPending, error, isRefetching, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useOrgArtifactList({ deleted: showDeleted });
  const { restore } = useOrgArtifactMutations();

  const onRestore = (item: OrgArtifactSummary) =>
    restore.mutate(item.id, {
      onSuccess: () => toast.success(`Restored "${item.title}"`),
      onError: failure => toast.error(apiErrorMessage(failure, 'Could not restore this artifact')),
    });

  const renderItems = () => {
    if (isPending) return <ListSkeleton />;
    if (error && items.length === 0) {
      return (
        <Alert
          color="danger"
          data-testid="org-artifact-list-error"
          endDecorator={
            <Button size="sm" variant="soft" color="danger" loading={isRefetching} onClick={() => void refetch()}>
              Try again
            </Button>
          }
        >
          Couldn&apos;t load this.
        </Alert>
      );
    }
    if (items.length === 0) return showDeleted ? <NothingDeleted /> : <NothingShared />;
    return (
      <Sheet
        component="ul"
        variant="outlined"
        data-testid="org-artifact-list"
        sx={{ m: 0, p: 0, listStyle: 'none', borderRadius: 'md' }}
      >
        {items.map(item => (
          <Box
            component="li"
            key={item.id}
            data-testid={`org-artifact-row-${item.id}`}
            sx={{
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
              px: 2,
              py: 1.25,
              borderBottom: '1px solid',
              borderColor: 'divider',
              '&:last-child': { borderBottom: 0 },
              ...(showDeleted ? {} : { '&:hover': { bgcolor: 'background.level1' } }),
            }}
          >
            <Box sx={{ flex: 1, minWidth: 0 }}>
              {showDeleted ? (
                <Typography level="title-sm" noWrap>
                  {item.title}
                </Typography>
              ) : (
                <Link
                  component={RouterLink}
                  to={`/org-artifacts/${item.id}`}
                  overlay
                  underline="none"
                  level="title-sm"
                  textColor="text.primary"
                  sx={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {item.title}
                </Link>
              )}
              <Typography level="body-xs" textColor="text.tertiary" noWrap>
                {item.organization.name}
                {item.updatedBy && ` - ${item.updatedBy.name}`}
              </Typography>
            </Box>
            {showDeleted ? (
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                loading={restore.isPending && restore.variables === item.id}
                disabled={restore.isPending}
                onClick={() => onRestore(item)}
                data-testid={`org-artifact-restore-${item.id}`}
              >
                Restore
              </Button>
            ) : (
              <Typography level="body-xs" textColor="text.tertiary" sx={{ flex: 'none' }}>
                {formatRelativeDate(item.updatedAt)}
              </Typography>
            )}
          </Box>
        ))}
      </Sheet>
    );
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {renderItems()}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        {hasNextPage && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            loading={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
            data-testid="org-artifact-list-load-more-btn"
          >
            Load more
          </Button>
        )}
        <Button
          size="sm"
          variant="plain"
          color="neutral"
          onClick={() => setShowDeleted(current => !current)}
          data-testid="org-artifact-list-deleted-btn"
        >
          {showDeleted ? 'Back to shared' : 'Recently deleted'}
        </Button>
      </Box>
    </Box>
  );
}

function ListSkeleton() {
  return (
    <Sheet variant="outlined" sx={{ borderRadius: 'md', p: 2 }} data-testid="org-artifact-list-loading">
      {[0, 1, 2, 3].map(row => (
        <Box key={row} sx={{ py: 0.75 }}>
          <Skeleton variant="text" level="title-sm" width="45%" />
          <Skeleton variant="text" level="body-xs" width="25%" />
        </Box>
      ))}
    </Sheet>
  );
}

function EmptyList({ title, detail, testId }: { title: string; detail: string; testId: string }) {
  return (
    <Sheet
      variant="outlined"
      data-testid={testId}
      sx={{ borderRadius: 'md', borderStyle: 'dashed', py: 6, px: 3, textAlign: 'center' }}
    >
      <Typography level="title-md">{title}</Typography>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ mt: 1 }}>
        {detail}
      </Typography>
    </Sheet>
  );
}

const NothingShared = () => (
  <EmptyList
    testId="org-artifact-list-empty"
    title="Nothing shared yet"
    detail="Share an artifact with your organization and it shows up here."
  />
);

const NothingDeleted = () => (
  <EmptyList
    testId="org-artifact-list-empty-deleted"
    title="Nothing deleted"
    detail="A deleted copy can be restored for 30 days."
  />
);
