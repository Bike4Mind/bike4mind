import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  List,
  ListItem,
  ListItemButton,
  Stack,
  Typography,
} from '@mui/joy';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import ArticleIcon from '@mui/icons-material/Article';
import TravelExploreIcon from '@mui/icons-material/TravelExplore';
import type { LakeFeedFileAddedItem, LakeFeedItem, LakeFeedRunFinishedItem } from '@bike4mind/common';
import { useLakeFeed } from '@client/app/hooks/data/dataLakes';
import { useGetFabFile } from '@client/app/hooks/data/fabFiles';
import DataLakeArticlePanel from '../DataLakeArticlePanel';
import { runDropHintParts, runStatusColor, runStatusWord } from '../research/runVerdict';

const formatAddedDate = (at: string): string =>
  new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

const addedCountLabel = (count: number): string => `Research added ${count} ${count === 1 ? 'item' : 'items'}`;

function FileRow({ item, canManage, onOpen }: { item: LakeFeedFileAddedItem; canManage: boolean; onOpen: () => void }) {
  const { source } = item;
  return (
    <ListItem>
      <ListItemButton
        onClick={onOpen}
        data-testid={`lake-feed-file-${item.fabFileId}`}
        sx={{ alignItems: 'flex-start', gap: 1.5, py: 1 }}
      >
        <ArticleIcon sx={{ fontSize: 18, color: 'text.tertiary', mt: 0.25 }} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography level="title-sm" sx={{ overflowWrap: 'anywhere' }}>
            {item.fileName}
          </Typography>
          <Stack direction="row" gap={1} flexWrap="wrap" alignItems="center" sx={{ mt: 0.25 }}>
            {source?.host && (
              <Typography level="body-xs" data-testid="lake-feed-file-host">
                {source.host}
              </Typography>
            )}
            <Typography level="body-xs" color="neutral" data-testid="lake-feed-file-date">
              Added {formatAddedDate(item.at)}
            </Typography>
            {source?.foundByResearch && (
              <Chip size="sm" variant="soft" data-testid="lake-feed-file-research">
                Found by research
              </Chip>
            )}
            {canManage && source?.admission && (
              <Chip size="sm" variant="outlined" color="neutral" data-testid="lake-feed-file-admission">
                {source.admission === 'auto' ? 'Auto-admitted' : 'Approved'}
              </Chip>
            )}
          </Stack>
        </Box>
      </ListItemButton>
    </ListItem>
  );
}

function RunRow({ item }: { item: LakeFeedRunFinishedItem }) {
  const { run } = item;
  const hint = run ? runDropHintParts(run)?.text : undefined;
  return (
    <ListItem data-testid={`lake-feed-run-${item.id}`} sx={{ alignItems: 'flex-start', gap: 1.5, py: 1 }}>
      <TravelExploreIcon sx={{ fontSize: 18, color: 'text.tertiary', mt: 0.25 }} />
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Stack direction="row" gap={1} flexWrap="wrap" alignItems="center">
          <Typography level="title-sm" data-testid="lake-feed-run-added">
            {addedCountLabel(item.addedCount)}
          </Typography>
          {run && (
            <Chip size="sm" color={runStatusColor(run)} data-testid="lake-feed-run-status">
              {runStatusWord(run)}
            </Chip>
          )}
          <Typography level="body-xs" color="neutral">
            {formatAddedDate(item.at)}
          </Typography>
        </Stack>
        {hint && (
          <Typography level="body-xs" color="neutral" data-testid="lake-feed-run-hint" sx={{ mt: 0.25 }}>
            {hint}
          </Typography>
        )}
      </Box>
    </ListItem>
  );
}

/** The opened file, read through the per-file route, which admits a lake reader by the lake gate. */
function OpenedFile({
  fabFileId,
  dataLakeId,
  lakeName,
  tagPrefix,
  canManage,
  canRebuild,
  onBack,
}: {
  fabFileId: string;
  dataLakeId: string;
  lakeName: string;
  tagPrefix?: string;
  canManage: boolean;
  canRebuild: boolean;
  onBack: () => void;
}) {
  const { data: file, isLoading, isError } = useGetFabFile(fabFileId);
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="lake-feed-opened">
      <Box sx={{ px: { xs: 2, sm: 3 }, pt: 1.5 }}>
        <Button
          size="sm"
          variant="plain"
          color="neutral"
          startDecorator={<ArrowBackIcon sx={{ fontSize: 16 }} />}
          onClick={onBack}
          data-testid="lake-feed-back-btn"
        >
          What is new
        </Button>
      </Box>
      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
          <CircularProgress size="sm" />
        </Box>
      ) : isError || !file ? (
        <Alert color="warning" sx={{ m: 2 }} data-testid="lake-feed-opened-error">
          This file could not be opened. It may have left the lake.
        </Alert>
      ) : (
        <DataLakeArticlePanel
          file={file}
          dataLakeId={dataLakeId}
          lakeName={lakeName}
          tagPrefix={tagPrefix}
          canManage={canManage}
          canRebuild={canRebuild}
          onRemoved={onBack}
        />
      )}
    </Box>
  );
}

/**
 * What is new on a lake: files that joined it and finished research runs, newest first. The server
 * projects each item for the viewer, so a reader's items carry no manage-only detail to hide here.
 */
export default function LakeFeed({
  lakeId,
  lakeName,
  tagPrefix,
  canManage,
  canRebuild,
  onOpenDecisions,
}: {
  lakeId: string;
  lakeName: string;
  tagPrefix?: string;
  canManage: boolean;
  canRebuild: boolean;
  onOpenDecisions?: () => void;
}) {
  const feed = useLakeFeed(lakeId);
  const [openedFileId, setOpenedFileId] = useState<string | null>(null);

  if (openedFileId) {
    return (
      <OpenedFile
        fabFileId={openedFileId}
        dataLakeId={lakeId}
        lakeName={lakeName}
        tagPrefix={tagPrefix}
        canManage={canManage}
        canRebuild={canRebuild}
        onBack={() => setOpenedFileId(null)}
      />
    );
  }

  if (feed.isLoading || feed.autoFetching) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }} data-testid="lake-feed-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }
  if (feed.isError) {
    return (
      <Alert color="danger" sx={{ m: 2 }} data-testid="lake-feed-error">
        What is new could not be loaded. Try again in a moment.
      </Alert>
    );
  }

  const pinned = canManage && feed.pinned && feed.pinned.count > 0 ? feed.pinned : undefined;

  return (
    <Box sx={{ px: { xs: 2, sm: 3 }, py: 2, overflow: 'auto', flex: 1, minHeight: 0 }} data-testid="lake-feed">
      {pinned && (
        <Alert
          color="primary"
          variant="soft"
          sx={{ mb: 2 }}
          data-testid="lake-feed-decisions-waiting"
          endDecorator={
            onOpenDecisions && (
              <Button size="sm" variant="plain" onClick={onOpenDecisions} data-testid="lake-feed-decisions-btn">
                Review
              </Button>
            )
          }
        >
          {pinned.count === 1 ? '1 decision waiting' : `${pinned.count} decisions waiting`}
        </Alert>
      )}
      {feed.items.length === 0 ? (
        feed.hasMore ? (
          <Typography level="body-sm" color="neutral" data-testid="lake-feed-nothing-recent">
            Nothing recent. Load older items to look further back.
          </Typography>
        ) : (
          <Typography level="body-sm" color="neutral" data-testid="lake-feed-empty">
            Nothing new yet. Files that join this lake will show up here.
          </Typography>
        )
      ) : (
        <List sx={{ '--ListItem-paddingX': '0px' }}>
          {feed.items.map((item: LakeFeedItem) =>
            item.kind === 'file_added' ? (
              <FileRow
                key={`file-${item.id}`}
                item={item}
                canManage={canManage}
                onOpen={() => setOpenedFileId(item.fabFileId)}
              />
            ) : (
              <RunRow key={`run-${item.id}`} item={item} />
            )
          )}
        </List>
      )}
      {feed.hasMore && (
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          loading={feed.isLoadingMore}
          onClick={() => void feed.loadMore()}
          data-testid="lake-feed-load-more-btn"
          sx={{ mt: 1 }}
        >
          Load more
        </Button>
      )}
    </Box>
  );
}
