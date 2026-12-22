import { useEffect, useState, type DragEvent } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Link from '@mui/joy/Link';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { AccountFile, AccountFilesApi } from '@shared/accountFiles';
import { CloseIcon, SearchIcon } from '../icons';
import { thinScrollbarSx } from '../layout';
import { STUDIO_PANE_WIDTH } from '../studio/layout';
import { useLoadMoreSentinel } from '../useLoadMoreSentinel';
import { B4mFileList } from './B4mFileList';
import { FILE_DRAG_TYPE } from './fileDrag';
import { safetyCaption } from './fileKind';
import { useAccountFilesFeed } from './useAccountFilesFeed';

const SEARCH_DEBOUNCE_MS = 250;
const DEFAULT_HINT = 'Click or drag a file into the chat';

export interface FilesPaneRowState {
  pickable: boolean;
  reason?: string;
}

export interface FilesPaneProps {
  /** studioPaneLayout(width) of the conversation region, as the Studio pane uses. */
  variant: 'docked' | 'stacked';
  api: AccountFilesApi | undefined;
  /** Changes when the signed-in account does, so the listing reloads. */
  accountKey: string;
  attachedIds: ReadonlySet<string>;
  onToggle: (file: AccountFile) => void;
  rowState?: (file: AccountFile) => FilesPaneRowState;
  footerNote?: string;
  onOpenFiles: () => void;
  /** The caller returns focus to the composer. */
  onClose: () => void;
}

/**
 * The account's files beside the conversation: ticking a row hands it to the caller, which owns
 * what "attached" means. No rename, delete or upload here; those live in the Files place.
 */
export function FilesPane(props: FilesPaneProps) {
  // Remounted per account, so no row, search or failure of the previous account survives.
  return <AccountFilesPane key={props.accountKey} {...props} />;
}

function AccountFilesPane({
  variant,
  api,
  accountKey,
  attachedIds,
  onToggle,
  rowState,
  footerNote,
  onOpenFiles,
  onClose,
}: FilesPaneProps) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const { feed, loadMore } = useAccountFilesFeed(api, search, `${accountKey}:${reloadTick}`);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim().slice(0, 200)), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const sentinel = useLoadMoreSentinel({
    hasMore: !!feed.nextCursor,
    loading: feed.loading,
    onLoadMore: loadMore,
    root: scroller,
  });

  // The safety scan wins over the caller's reason, matching the caption B4mFileList shows.
  const pickable = (file: AccountFile) => !safetyCaption(file) && (rowState?.(file).pickable ?? true);
  const toggle = (file: AccountFile) => {
    if (pickable(file) || attachedIds.has(file.id)) onToggle(file);
  };
  const rowNote = (file: AccountFile) => {
    const state = rowState?.(file);
    return state && !state.pickable ? state.reason : undefined;
  };
  const onRowDragStart = (event: DragEvent<HTMLDivElement>, file: AccountFile) => {
    if (!pickable(file)) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData(FILE_DRAG_TYPE, file.id);
  };

  let content;
  if (feed.failure && feed.files.length === 0) {
    content = (
      <Stack sx={{ alignItems: 'center', gap: 1, p: 3 }} data-testid="files-pane-error">
        <Typography level="body-sm">
          {feed.failure === 'offline' ? "You're offline" : "Couldn't load your files"}
        </Typography>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={() => setReloadTick(n => n + 1)}
          data-testid="files-pane-retry-btn"
        >
          Try again
        </Button>
      </Stack>
    );
  } else if (!feed.loaded || (feed.loading && feed.files.length === 0)) {
    content = (
      <Typography level="body-sm" textColor="text.tertiary" sx={{ p: 3, textAlign: 'center' }}>
        Loading your files...
      </Typography>
    );
  } else if (feed.files.length === 0) {
    content = (
      <Typography
        level="body-sm"
        textColor="text.tertiary"
        sx={{ p: 3, textAlign: 'center' }}
        data-testid="files-pane-empty"
      >
        {search ? `No files match "${search}"` : 'No files yet'}
      </Typography>
    );
  } else {
    content = (
      <B4mFileList
        files={feed.files}
        mode="pane"
        api={api}
        selected={attachedIds}
        onActivate={toggle}
        onToggle={toggle}
        rowNote={rowNote}
        isLocked={file => !pickable(file) && !attachedIds.has(file.id)}
        onRowDragStart={onRowDragStart}
        footer={
          <>
            <Box ref={sentinel.ref} sx={{ height: 1 }} />
            {feed.nextCursor && sentinel.stalled && !feed.loading && (
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                onClick={loadMore}
                sx={{ mx: 'auto', display: 'flex' }}
                data-testid="files-pane-load-more-btn"
              >
                Load more
              </Button>
            )}
          </>
        }
      />
    );
  }

  return (
    <Box
      component="aside"
      aria-labelledby="files-pane-title"
      data-testid="files-pane"
      data-variant={variant}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented) onClose();
      }}
      sx={{
        width: variant === 'stacked' ? '100%' : STUDIO_PANE_WIDTH,
        height: variant === 'stacked' ? '50%' : undefined,
        flexShrink: 0,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        borderLeft: variant === 'docked' ? '1px solid' : undefined,
        borderTop: variant === 'stacked' ? '1px solid' : undefined,
        borderColor: 'divider',
      }}
    >
      <Stack direction="row" sx={{ alignItems: 'center', px: 1.5, pt: 1, gap: 1 }}>
        <Typography id="files-pane-title" level="title-sm" sx={{ flex: 1 }}>
          Files
        </Typography>
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label="Close Files"
          onClick={onClose}
          data-testid="files-pane-close-btn"
        >
          <CloseIcon />
        </IconButton>
      </Stack>
      <Box sx={{ px: 1.5, py: 1 }}>
        <Input
          size="sm"
          placeholder="Search files"
          value={query}
          onChange={event => setQuery(event.target.value)}
          startDecorator={<SearchIcon />}
          slotProps={{ input: { 'aria-label': 'Search files', 'data-testid': 'files-pane-search-input' } }}
          onKeyDown={event => {
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              setQuery('');
            }
          }}
        />
      </Box>
      <Box ref={setScroller} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 1, ...thinScrollbarSx }}>
        {content}
      </Box>
      <Stack
        direction="row"
        sx={{ alignItems: 'center', gap: 1, px: 1.5, py: 1, borderTop: '1px solid', borderColor: 'divider' }}
      >
        <Typography level="body-xs" textColor="text.tertiary" sx={{ flex: 1 }} data-testid="files-pane-footer-note">
          {footerNote ?? DEFAULT_HINT}
        </Typography>
        <Link component="button" level="body-xs" onClick={onOpenFiles} data-testid="files-pane-open-files-link">
          Open Files
        </Link>
      </Stack>
    </Box>
  );
}
