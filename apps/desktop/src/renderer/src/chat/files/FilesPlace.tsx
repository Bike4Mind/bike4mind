import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import LinearProgress from '@mui/joy/LinearProgress';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Snackbar from '@mui/joy/Snackbar';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  MAX_ACCOUNT_FILE_IDS,
  type AccountFile,
  type AccountFilePreview,
  type AccountFilesApi,
  type AccountFilesFailure,
} from '@shared/accountFiles';
import { formatBytes } from '../Attachments';
import { formatChatDate } from '../formatChatDate';
import { CloseIcon, ReloadIcon, SearchIcon } from '../icons';
import { thinScrollbarSx } from '../layout';
import { isMac } from '../platform';
import { useElementWidth } from '../sessionPanelState';
import { toAttachmentInputs } from '../useAttachments';
import { useLoadMoreSentinel } from '../useLoadMoreSentinel';
import { B4mFileList } from './B4mFileList';
import { canOpenKind, fileKind, safetyCaption, typeMark } from './fileKind';
import { uploadFailureText, uploadStepText, type FileUploads } from './useFileUploads';

/** Ticked rows one message can carry (the composer's limit, see the Files pane). */
export const MAX_FILES_PER_NEW_CHAT = 10;
const NARROW_WIDTH = 760;
const SEARCH_DEBOUNCE_MS = 250;

interface Feed {
  files: AccountFile[];
  nextCursor: string | null;
  loading: boolean;
  failure: AccountFilesFailure | null;
  loaded: boolean;
}

const EMPTY_FEED: Feed = { files: [], nextCursor: null, loading: true, failure: null, loaded: false };

function useAccountFilesFeed(api: AccountFilesApi | undefined, search: string, reloadKey: string) {
  const [feed, setFeed] = useState<Feed>(EMPTY_FEED);
  const request = useRef(0);

  const load = useCallback(
    async (cursor: string | null) => {
      const token = ++request.current;
      setFeed(current => ({ ...current, loading: true }));
      const result = api
        ? await api.list({ ...(cursor ? { cursor } : {}), ...(search ? { search } : {}) })
        : ({ ok: false, reason: 'failed' } as const);
      if (token !== request.current) return;
      setFeed(current =>
        result.ok
          ? {
              files: cursor ? [...current.files, ...result.files] : result.files,
              nextCursor: result.nextCursor,
              loading: false,
              failure: null,
              loaded: true,
            }
          : { ...current, loading: false, failure: result.reason, loaded: true }
      );
    },
    [api, search]
  );

  useEffect(() => {
    void load(null);
  }, [load, reloadKey]);

  const latest = useRef(feed);
  latest.current = feed;
  const loadMore = useCallback(() => {
    const { loading, nextCursor } = latest.current;
    if (!loading && nextCursor) void load(nextCursor);
  }, [load]);

  return { feed, setFeed, loadMore };
}

function fileCount(count: number): string {
  return count === 1 ? '1 file' : `${count} files`;
}

function CenteredState({
  title,
  body,
  action,
  testId,
}: {
  title: string;
  body?: string;
  action?: ReactNode;
  testId: string;
}) {
  return (
    <Stack
      spacing={0.75}
      sx={{ maxWidth: 420, mx: 'auto', mt: 10, px: 2, textAlign: 'center', alignItems: 'center' }}
      data-testid={testId}
    >
      <Typography level="title-md">{title}</Typography>
      {body && (
        <Typography level="body-sm" textColor="text.tertiary">
          {body}
        </Typography>
      )}
      {action && <Box sx={{ pt: 1 }}>{action}</Box>}
    </Stack>
  );
}

function FileDetails({
  file,
  api,
  disabled,
  narrow,
  onClose,
  onDownload,
  onOpen,
  onUseInNewChat,
}: {
  file: AccountFile;
  api: AccountFilesApi | undefined;
  disabled: boolean;
  narrow: boolean;
  onClose: () => void;
  onDownload: () => void;
  onOpen: () => void;
  onUseInNewChat?: () => void;
}) {
  const kind = fileKind(file);
  const blocked = !!safetyCaption(file) || disabled;
  const media = kind === 'Audio' || kind === 'Video';
  const [preview, setPreview] = useState<AccountFilePreview | null>(null);
  const [play, setPlay] = useState(false);
  useEffect(() => {
    setPreview(null);
    setPlay(false);
  }, [file.id]);
  useEffect(() => {
    if (!api || blocked || (media && !play) || !(kind === 'Image' || kind === 'Text' || media)) return;
    let live = true;
    void api.preview(file.id).then(result => {
      if (live) setPreview(result.ok ? result.preview : { kind: 'none' });
    });
    return () => {
      live = false;
    };
  }, [api, blocked, file.id, kind, media, play]);

  let body: ReactNode = (
    <Stack spacing={1} sx={{ alignItems: 'center', py: 3 }}>
      <Typography level="title-lg">{typeMark(file)}</Typography>
      <Typography level="body-sm" textColor="text.tertiary">
        No preview here. Open it or download it.
      </Typography>
    </Stack>
  );
  if (media && !play && !blocked) {
    body = (
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        onClick={() => setPlay(true)}
        data-testid="file-details-play-btn"
      >
        Play
      </Button>
    );
  } else if (preview?.kind === 'media') {
    body =
      kind === 'Video' ? (
        <video src={preview.url} controls autoPlay style={{ width: '100%' }} />
      ) : kind === 'Audio' ? (
        <audio src={preview.url} controls autoPlay style={{ width: '100%' }} />
      ) : (
        <img src={preview.url} alt={file.name} style={{ width: '100%', borderRadius: 6 }} />
      );
  } else if (preview?.kind === 'text') {
    body = (
      <Box
        component="pre"
        sx={{ m: 0, fontSize: 12, whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto', ...thinScrollbarSx }}
      >
        {preview.text}
      </Box>
    );
  }

  const facts: [string, string][] = [
    ['Kind', kind],
    ['Size', formatBytes(file.size)],
    ['Added', formatChatDate(file.createdAt)],
  ];
  return (
    <Stack
      spacing={1.5}
      sx={{
        width: narrow ? '100%' : 340,
        flexShrink: 0,
        p: 2,
        borderLeft: narrow ? undefined : '1px solid',
        borderColor: 'divider',
        overflowY: 'auto',
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
      data-testid="file-details"
    >
      <Stack direction="row" sx={{ alignItems: 'center', gap: 1 }}>
        {narrow && (
          <Button size="sm" variant="plain" color="neutral" onClick={onClose} data-testid="file-details-back-btn">
            Back
          </Button>
        )}
        <Typography level="title-sm" sx={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
          {file.name}
        </Typography>
        {!narrow && (
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Close"
            onClick={onClose}
            data-testid="file-details-close-btn"
          >
            <CloseIcon />
          </IconButton>
        )}
      </Stack>
      {safetyCaption(file) && (
        <Typography level="body-sm" color="warning">
          {safetyCaption(file)}
        </Typography>
      )}
      <Box>{body}</Box>
      <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 2, rowGap: 0.5 }}>
        {facts.map(([label, value]) => (
          <Box key={label} sx={{ display: 'contents' }}>
            <Typography component="dt" level="body-xs" textColor="text.tertiary">
              {label}
            </Typography>
            <Typography component="dd" level="body-xs" sx={{ m: 0 }}>
              {value}
            </Typography>
          </Box>
        ))}
      </Box>
      <Stack direction="row" sx={{ gap: 1, flexWrap: 'wrap' }}>
        {onUseInNewChat && (
          <Button size="sm" disabled={blocked} onClick={onUseInNewChat} data-testid="file-details-use-btn">
            Use in a new chat
          </Button>
        )}
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={blocked}
          onClick={onDownload}
          data-testid="file-details-download-btn"
        >
          Download
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={blocked || !canOpenKind(kind)}
          onClick={onOpen}
          data-testid="file-details-open-btn"
        >
          Open
        </Button>
      </Stack>
    </Stack>
  );
}

function RenameDialog({
  file,
  onCancel,
  onSave,
}: {
  file: AccountFile;
  onCancel: () => void;
  onSave: (name: string) => Promise<boolean>;
}) {
  const dot = file.name.lastIndexOf('.');
  const ending = dot > 0 ? file.name.slice(dot) : '';
  const [value, setValue] = useState(file.name);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    let name = value.trim();
    if (!name) return;
    if (ending && !name.toLowerCase().endsWith(ending.toLowerCase())) name += ending;
    if (name === file.name) return onCancel();
    setBusy(true);
    const ok = await onSave(name.slice(0, 255));
    setBusy(false);
    setFailed(!ok);
  };
  return (
    <Modal open onClose={onCancel}>
      <ModalDialog size="sm" data-testid="file-rename-dialog">
        <DialogTitle>Rename</DialogTitle>
        <Input
          autoFocus
          value={value}
          disabled={busy}
          onChange={event => setValue(event.target.value)}
          onFocus={event => event.target.setSelectionRange(0, ending ? value.length - ending.length : value.length)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void save();
            }
          }}
          slotProps={{ input: { maxLength: 255, 'aria-label': 'File name', 'data-testid': 'file-rename-input' } }}
        />
        <Typography level="body-xs" textColor="text.tertiary">
          Enter to save, Esc to cancel
        </Typography>
        {failed && (
          <Typography level="body-sm" color="danger" data-testid="file-rename-error">
            Couldn&apos;t rename this file. Try again.
          </Typography>
        )}
      </ModalDialog>
    </Modal>
  );
}

function DeleteDialog({
  files,
  onCancel,
  onConfirm,
}: {
  files: AccountFile[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const one = files.length === 1;
  return (
    <Modal open onClose={onCancel}>
      <ModalDialog role="alertdialog" size="sm" sx={{ maxWidth: 440 }} data-testid="file-delete-dialog">
        <DialogTitle>{one ? `Delete "${files[0]?.name}"?` : `Delete ${files.length} files?`}</DialogTitle>
        <DialogContent>
          {one
            ? "It will be removed from every chat, project and data lake that uses it, and from anyone you shared it with. If you published a page from it, that page is taken down. This can't be undone."
            : "They will be removed from every chat, project and data lake that uses them, and from anyone you shared them with. Pages you published from them stay online. This can't be undone."}
        </DialogContent>
        <DialogActions>
          <Button color="danger" onClick={onConfirm} data-testid="file-delete-confirm-btn">
            {one ? 'Delete' : `Delete ${files.length} files`}
          </Button>
          <Button variant="plain" color="neutral" onClick={onCancel} data-testid="file-delete-cancel-btn">
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

interface Message {
  text: string;
  action?: { label: string; run: () => void };
}

/**
 * The Files place's All files view: the account's uploaded files with search, upload, details,
 * rename, delete and download. Remount it (key) on an account change so nothing carries over.
 */
export function FilesPlace({
  api,
  uploads,
  online,
  introVisible,
  onDismissIntro,
  onShowGenerated,
  onUseInNewChat,
}: {
  api: AccountFilesApi | undefined;
  uploads: FileUploads;
  online: boolean;
  introVisible: boolean;
  onDismissIntro: () => void;
  onShowGenerated: () => void;
  onUseInNewChat?: (files: AccountFile[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const { feed, setFeed, loadMore } = useAccountFilesFeed(api, search, `${reloadTick}:${uploads.landed}`);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ file: AccountFile; anchor: HTMLElement } | null>(null);
  const [renaming, setRenaming] = useState<AccountFile | null>(null);
  const [deleting, setDeleting] = useState<AccountFile[] | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [atLimit, setAtLimit] = useState(false);
  const [region, width] = useElementWidth<HTMLDivElement>();
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const searchInput = useRef<HTMLInputElement | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const narrow = (width ?? 0) > 0 && (width ?? 0) < NARROW_WIDTH;
  const offline = !online || feed.failure === 'offline';
  const actionsOff = offline;

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim().slice(0, 200)), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  // Capture phase, so the chat's own find (useThreadFind) sees the event already handled.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (!mod || event.shiftKey || event.key.toLowerCase() !== 'f') return;
      event.preventDefault();
      searchInput.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  useEffect(() => {
    if (uploads.notice) setMessage({ text: uploads.notice });
  }, [uploads.notice]);

  const sentinel = useLoadMoreSentinel({
    hasMore: !!feed.nextCursor,
    loading: feed.loading,
    onLoadMore: loadMore,
    root: scroller,
  });

  const files = feed.files;
  const byId = (id: string) => files.find(file => file.id === id);
  const openFile = openId ? (byId(openId) ?? null) : null;
  const selectedFiles = files.filter(file => selected.has(file.id));

  const tick = (ids: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) {
      if (!on) next.delete(id);
      else if (next.size < MAX_ACCOUNT_FILE_IDS) next.add(id);
    }
    setAtLimit(on && ids.some(id => !next.has(id)));
    setSelected(next);
  };

  const toggle = (file: AccountFile) => {
    tick([file.id], !selected.has(file.id));
    setAnchorId(file.id);
  };

  const extend = (file: AccountFile) => {
    const from = files.findIndex(row => row.id === (anchorId ?? file.id));
    const to = files.findIndex(row => row.id === file.id);
    if (from < 0 || to < 0) return toggle(file);
    tick(
      files.slice(Math.min(from, to), Math.max(from, to) + 1).map(row => row.id),
      true
    );
  };

  const activate = (file: AccountFile) => {
    setOpenId(file.id);
    // Re-read on open, so a row still being checked catches up without polling.
    void api?.get(file.id).then(result => {
      if (result.ok)
        setFeed(current => ({ ...current, files: current.files.map(row => (row.id === file.id ? result.file : row)) }));
    });
  };

  const removeRows = (ids: string[]) => {
    const gone = new Set(ids);
    setFeed(current => ({ ...current, files: current.files.filter(file => !gone.has(file.id)) }));
    setSelected(current => new Set([...current].filter(id => !gone.has(id))));
    if (openId && gone.has(openId)) setOpenId(null);
  };

  const download = async (file: AccountFile) => {
    if (!api) return;
    const result = await api.download(file.id);
    if (!result.ok) return setMessage({ text: `Couldn't download "${file.name}". Try again.` });
    const path = result.path;
    if (path) {
      setMessage({
        text: `Saved "${file.name}"`,
        action: { label: isMac ? 'Show in Finder' : 'Show in folder', run: () => void api.reveal(path) },
      });
    }
  };

  const downloadMany = async (rows: AccountFile[]) => {
    if (!api) return;
    if (rows.length === 1 && rows[0]) return download(rows[0]);
    const result = await api.downloadMany(rows.map(file => file.id));
    if (!result.ok) return setMessage({ text: "Couldn't download these files. Try again." });
    const folder = result.folder;
    if (!folder) return;
    if (result.saved === 0) return setMessage({ text: "Couldn't download these files. Try again." });
    setMessage({
      text: result.failed.length
        ? `Saved ${fileCount(result.saved)}. ${result.failed.length} couldn't be downloaded.`
        : `Saved ${fileCount(result.saved)}`,
      action: { label: isMac ? 'Show in Finder' : 'Show in folder', run: () => void api.reveal(folder) },
    });
  };

  const open = async (file: AccountFile) => {
    const result = await api?.open(file.id);
    if (result && !result.ok) setMessage({ text: `Couldn't open "${file.name}". Try again.` });
  };

  const confirmDelete = async () => {
    const rows = deleting ?? [];
    setDeleting(null);
    if (!api || rows.length === 0) return;
    if (rows.length === 1 && rows[0]) {
      const result = await api.delete(rows[0].id);
      if (result.ok || result.reason === 'not-found') {
        removeRows([rows[0].id]);
        setMessage({ text: 'Deleted 1 file' });
      } else setMessage({ text: "Deleted 0 files. 1 couldn't be deleted." });
      return;
    }
    const result = await api.bulkDelete(rows.map(file => file.id));
    if (!result.ok) return setMessage({ text: `Deleted 0 files. ${rows.length} couldn't be deleted.` });
    removeRows([...result.deleted, ...result.unshared, ...result.notFound]);
    // An unshared file still exists for its owner; only this account lost access to it.
    const deleted = result.deleted.length + result.notFound.length;
    const parts: string[] = [];
    if (deleted > 0 || result.unshared.length === 0) parts.push(`Deleted ${fileCount(deleted)}`);
    if (result.unshared.length) parts.push(`Removed ${fileCount(result.unshared.length)} shared with you`);
    if (result.failed.length) parts.push(`${result.failed.length} couldn't be deleted`);
    setMessage({ text: parts.join('. ') + (parts.length > 1 ? '.' : '') });
  };

  const rename = async (file: AccountFile, fileName: string) => {
    const result = await api?.rename({ id: file.id, fileName });
    if (!result?.ok) return false;
    setFeed(current => ({ ...current, files: current.files.map(row => (row.id === file.id ? result.file : row)) }));
    setRenaming(null);
    return true;
  };

  const uploadPicked = async (picked: File[]) => {
    if (picked.length === 0) return;
    await uploads.start(await toAttachmentInputs(picked));
  };

  const escape = () => {
    if (openId) setOpenId(null);
    else if (selected.size > 0) setSelected(new Set());
    else if (query) setQuery('');
  };

  const pickBlocked = (rows: AccountFile[]) => actionsOff || rows.some(file => !!safetyCaption(file));

  let content: ReactNode;
  if (files.length === 0) {
    if (!online || feed.failure === 'offline') {
      content = (
        <CenteredState
          title="You're offline"
          body="Connect to the internet to browse your Bike4Mind files."
          testId="files-offline"
        />
      );
    } else if (feed.failure === 'signed-out') {
      content = (
        <CenteredState
          title="Sign in to see your files"
          body="Files you uploaded on the web are already there."
          testId="files-signed-out"
        />
      );
    } else if (feed.failure) {
      content = (
        <CenteredState
          title="Couldn't load your files"
          action={
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={() => setReloadTick(n => n + 1)}
              data-testid="files-retry-btn"
            >
              Try again
            </Button>
          }
          testId="files-error"
        />
      );
    } else if (!feed.loaded || feed.loading) {
      content = <CenteredState title="Loading your files..." testId="files-loading" />;
    } else if (search) {
      content = (
        <CenteredState
          title={`No files match "${search}"`}
          body="Search looks at file names. Files shared with you are only on the web for now."
          testId="files-no-match"
        />
      );
    } else if (uploads.rows.length === 0) {
      content = (
        <CenteredState
          title="No files yet"
          body="Files you upload here or on the web show up in this list. Drop one anywhere to start."
          action={
            <Button size="sm" onClick={() => picker.current?.click()} data-testid="files-empty-upload-btn">
              Upload
            </Button>
          }
          testId="files-empty"
        />
      );
    }
  }
  if (!content && files.length > 0) {
    content = (
      <B4mFileList
        files={files}
        mode="place"
        api={api}
        selected={selected}
        openId={openId}
        disabled={actionsOff}
        listRef={node => {
          list.current = node;
        }}
        onActivate={activate}
        onToggle={toggle}
        onExtend={extend}
        onSelectAll={() =>
          tick(
            files.map(file => file.id),
            true
          )
        }
        onRequestDelete={file => setDeleting(selected.has(file.id) && selected.size > 1 ? selectedFiles : [file])}
        onRequestRename={setRenaming}
        onRequestMenu={(file, anchor) => setMenu({ file, anchor })}
        onEscape={escape}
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
                data-testid="files-load-more-btn"
              >
                Load more
              </Button>
            )}
          </>
        }
      />
    );
  }

  const showList = !(narrow && openFile);
  return (
    <Stack ref={region} direction="row" sx={{ flex: 1, minWidth: 0, minHeight: 0 }} data-testid="files-place">
      {showList && (
        <Stack sx={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          <Stack direction="row" sx={{ gap: 1, px: 2, pt: 1.5, pb: 1, alignItems: 'center' }}>
            <Input
              size="sm"
              placeholder="Search files"
              value={query}
              onChange={event => setQuery(event.target.value)}
              startDecorator={<SearchIcon />}
              sx={{ flex: 1 }}
              slotProps={{
                input: { ref: searchInput, 'aria-label': 'Search files', 'data-testid': 'files-search-input' },
              }}
              onKeyDown={event => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  list.current?.querySelector<HTMLElement>('[role="option"]')?.focus();
                } else if (event.key === 'Escape' && query) {
                  event.stopPropagation();
                  setQuery('');
                }
              }}
            />
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Refresh"
              onClick={() => setReloadTick(n => n + 1)}
              data-testid="files-refresh-btn"
            >
              <ReloadIcon />
            </IconButton>
            <Button
              size="sm"
              disabled={actionsOff}
              onClick={() => picker.current?.click()}
              data-testid="files-upload-btn"
            >
              Upload
            </Button>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={event => {
                const picked = Array.from(event.target.files ?? []);
                event.target.value = '';
                void uploadPicked(picked);
              }}
              data-testid="files-upload-input"
            />
          </Stack>
          <Box ref={setScroller} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 1, ...thinScrollbarSx }}>
            {introVisible && (
              <Stack
                direction="row"
                sx={{ alignItems: 'center', gap: 1, mx: 1, mb: 1, p: 1, borderRadius: 'sm', bgcolor: 'primary.softBg' }}
                data-testid="files-intro-note"
              >
                <Typography level="body-sm" sx={{ flex: 1 }}>
                  {narrow
                    ? 'Library is now part of Files.'
                    : 'Library is now part of Files. Images and videos you generate are under Generated media.'}
                </Typography>
                <Button
                  size="sm"
                  variant="plain"
                  onClick={onShowGenerated}
                  data-testid="files-intro-show-generated-btn"
                >
                  Show generated
                </Button>
                <IconButton
                  size="sm"
                  variant="plain"
                  color="neutral"
                  aria-label="Dismiss"
                  onClick={onDismissIntro}
                  data-testid="files-intro-dismiss-btn"
                >
                  <CloseIcon />
                </IconButton>
              </Stack>
            )}
            {offline && files.length > 0 && (
              <Typography
                level="body-sm"
                textColor="text.tertiary"
                sx={{ px: 1, pb: 1 }}
                data-testid="files-offline-line"
              >
                You&apos;re offline
              </Typography>
            )}
            {uploads.rows.length > 0 && (
              <Box role="group" aria-label="Uploading" sx={{ pb: 1 }} data-testid="files-uploading">
                <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1, py: 0.5 }}>
                  Uploading
                </Typography>
                {uploads.rows.map(row => (
                  <Stack
                    key={row.uploadId}
                    sx={{ px: 1, py: 0.5, gap: 0.5 }}
                    data-testid={`files-upload-${row.uploadId}`}
                  >
                    <Stack direction="row" sx={{ alignItems: 'center', gap: 1 }}>
                      <Typography level="body-sm" noWrap sx={{ flex: 1 }} title={row.name}>
                        {row.name}
                      </Typography>
                      <Typography
                        level="body-xs"
                        color={row.state === 'failed' ? 'danger' : 'neutral'}
                        aria-live="polite"
                      >
                        {row.state === 'failed' ? uploadFailureText(row.refusal) : uploadStepText(row)}
                      </Typography>
                      {row.state === 'failed' && row.input && (
                        <Button
                          size="sm"
                          variant="plain"
                          onClick={() => uploads.retry(row.uploadId)}
                          data-testid={`files-upload-retry-${row.uploadId}`}
                        >
                          Try again
                        </Button>
                      )}
                      {row.state === 'failed' && (
                        <IconButton
                          size="sm"
                          variant="plain"
                          color="neutral"
                          aria-label="Dismiss"
                          onClick={() => uploads.dismiss(row.uploadId)}
                        >
                          <CloseIcon />
                        </IconButton>
                      )}
                    </Stack>
                    {row.state !== 'failed' && <LinearProgress size="sm" />}
                  </Stack>
                ))}
              </Box>
            )}
            {content}
          </Box>
          {selected.size > 0 && (
            <Stack
              direction="row"
              sx={{ alignItems: 'center', gap: 1, px: 2, py: 1, borderTop: '1px solid', borderColor: 'divider' }}
              data-testid="files-selection-bar"
            >
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label="Clear selection"
                onClick={() => setSelected(new Set())}
              >
                <CloseIcon />
              </IconButton>
              <Typography level="body-sm" aria-live="polite" data-testid="files-selection-count">
                {selected.size} selected
              </Typography>
              {atLimit && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="files-selection-limit">
                  Up to 100 files at a time
                </Typography>
              )}
              <Box sx={{ flex: 1 }} />
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                onClick={() =>
                  tick(
                    files.map(file => file.id),
                    true
                  )
                }
                data-testid="files-select-all-btn"
              >
                Select all
              </Button>
              {onUseInNewChat && (
                <Button
                  size="sm"
                  variant="plain"
                  disabled={selected.size > MAX_FILES_PER_NEW_CHAT || pickBlocked(selectedFiles)}
                  onClick={() => onUseInNewChat(selectedFiles)}
                >
                  Use in a new chat
                </Button>
              )}
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                disabled={pickBlocked(selectedFiles)}
                onClick={() => void downloadMany(selectedFiles)}
                data-testid="files-selection-download-btn"
              >
                Download
              </Button>
              <Button
                size="sm"
                variant="plain"
                color="danger"
                disabled={actionsOff}
                onClick={() => setDeleting(selectedFiles)}
                data-testid="files-selection-delete-btn"
              >
                Delete
              </Button>
            </Stack>
          )}
        </Stack>
      )}
      {openFile && (
        <FileDetails
          file={openFile}
          api={api}
          disabled={actionsOff}
          narrow={narrow}
          onClose={() => {
            const id = openFile.id;
            setOpenId(null);
            requestAnimationFrame(() =>
              list.current?.querySelector<HTMLElement>(`[data-testid="file-row-${id}"]`)?.focus()
            );
          }}
          onDownload={() => void download(openFile)}
          onOpen={() => void open(openFile)}
          onUseInNewChat={onUseInNewChat ? () => onUseInNewChat([openFile]) : undefined}
        />
      )}
      <Menu
        open={!!menu}
        anchorEl={menu?.anchor}
        onClose={() => setMenu(null)}
        size="sm"
        placement="bottom-end"
        data-testid="file-row-menu"
      >
        {menu && [
          <MenuItem
            key="open"
            disabled={pickBlocked([menu.file]) || !canOpenKind(fileKind(menu.file))}
            onClick={() => (setMenu(null), void open(menu.file))}
          >
            Open
          </MenuItem>,
          onUseInNewChat ? (
            <MenuItem
              key="use"
              disabled={pickBlocked([menu.file])}
              onClick={() => (setMenu(null), onUseInNewChat([menu.file]))}
            >
              Use in a new chat
            </MenuItem>
          ) : null,
          <MenuItem
            key="download"
            disabled={pickBlocked([menu.file])}
            onClick={() => (setMenu(null), void download(menu.file))}
          >
            Download
          </MenuItem>,
          <MenuItem
            key="rename"
            onClick={() => (setMenu(null), setRenaming(menu.file))}
            data-testid="file-row-menu-rename"
          >
            Rename
          </MenuItem>,
          <MenuItem
            key="delete"
            color="danger"
            onClick={() => (setMenu(null), setDeleting([menu.file]))}
            data-testid="file-row-menu-delete"
          >
            Delete...
          </MenuItem>,
        ]}
      </Menu>
      {renaming && (
        <RenameDialog file={renaming} onCancel={() => setRenaming(null)} onSave={name => rename(renaming, name)} />
      )}
      {deleting && (
        <DeleteDialog files={deleting} onCancel={() => setDeleting(null)} onConfirm={() => void confirmDelete()} />
      )}
      <Snackbar
        open={!!message}
        autoHideDuration={6000}
        onClose={(_event, reason) => {
          if (reason !== 'clickaway') {
            setMessage(null);
            uploads.clearNotice();
          }
        }}
        endDecorator={
          message?.action ? (
            <Button size="sm" variant="plain" onClick={() => (message.action?.run(), setMessage(null))}>
              {message.action.label}
            </Button>
          ) : undefined
        }
        data-testid="files-message"
      >
        {message?.text}
      </Snackbar>
    </Stack>
  );
}
