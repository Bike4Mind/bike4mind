import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import Box from '@mui/joy/Box';
import Checkbox from '@mui/joy/Checkbox';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { AccountFile, AccountFilesApi } from '@shared/accountFiles';
import { formatBytes } from '../Attachments';
import { groupByDate } from '../dateGroups';
import { formatChatDate } from '../formatChatDate';
import { MoreIcon, SoundIcon, VideoIcon } from '../icons';
import { isMac } from '../platform';
import { fileKind, safetyCaption, typeMark } from './fileKind';

export interface B4mFileListProps {
  files: readonly AccountFile[];
  /** 'place' has a row menu; 'pane' rows only toggle (see FilesPane). */
  mode: 'place' | 'pane';
  api: Pick<AccountFilesApi, 'preview'> | undefined;
  selected: ReadonlySet<string>;
  openId?: string | null;
  /** Click or Enter. */
  onActivate: (file: AccountFile) => void;
  /** Checkbox, Space or Cmd/Ctrl-click. */
  onToggle: (file: AccountFile) => void;
  /** Shift-click or Shift+arrow: tick from the last ticked row to this one. */
  onExtend?: (file: AccountFile) => void;
  onSelectAll?: () => void;
  onRequestDelete?: (file: AccountFile) => void;
  onRequestRename?: (file: AccountFile) => void;
  onRequestMenu?: (file: AccountFile, anchor: HTMLElement) => void;
  onEscape?: () => void;
  /** A caller's reason a row is unavailable, shown and announced like a safety caption (which wins). */
  rowNote?: (file: AccountFile) => string | undefined;
  /** A row whose checkbox shows disabled (it can still be unticked while it is selected). */
  isLocked?: (file: AccountFile) => boolean;
  /** Makes rows draggable; the caller sets the drag data. */
  onRowDragStart?: (event: DragEvent<HTMLDivElement>, file: AccountFile) => void;
  /** Rendered after the last row: the paging sentinel or Load more. */
  footer?: ReactNode;
  disabled?: boolean;
  listRef?: (node: HTMLDivElement | null) => void;
}

const MIDDOT = '\u00b7';

export function fileMeta(file: AccountFile): string {
  return [fileKind(file), formatBytes(file.size), formatChatDate(file.createdAt)].filter(Boolean).join(` ${MIDDOT} `);
}

function useNearViewport(): [(node: HTMLElement | null) => void, boolean] {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!node || near) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setNear(true);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, near]);
  return [setNode, near];
}

function FileWell({ file, api, dim }: { file: AccountFile; api: B4mFileListProps['api']; dim: boolean }) {
  const kind = fileKind(file);
  const image = kind === 'Image' && file.moderation === 'clean';
  const [ref, near] = useNearViewport();
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!image || !near || !api) return;
    let live = true;
    void api.preview(file.id).then(result => {
      if (live && result.ok && result.preview.kind === 'media') setUrl(result.preview.url);
    });
    return () => {
      live = false;
    };
  }, [api, file.id, image, near]);
  let mark: ReactNode = (
    <Typography level="body-xs" sx={{ fontSize: 9, fontWeight: 'lg' }}>
      {typeMark(file)}
    </Typography>
  );
  if (kind === 'Video') mark = <VideoIcon />;
  if (kind === 'Audio') mark = <SoundIcon />;
  return (
    <Box
      ref={ref}
      sx={{
        width: 32,
        height: 32,
        flexShrink: 0,
        borderRadius: 'sm',
        bgcolor: 'background.level2',
        display: 'grid',
        placeItems: 'center',
        overflow: 'hidden',
        opacity: dim ? 0.5 : 1,
      }}
      data-testid="file-row-well"
    >
      {url ? <img src={url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : mark}
    </Box>
  );
}

/**
 * The account's files as a multi-select listbox grouped by date: the one list the Files place
 * and the Files pane both draw. It keeps only the focused row; selection and the open row are
 * the caller's.
 */
export function B4mFileList({
  files,
  mode,
  api,
  selected,
  openId,
  onActivate,
  onToggle,
  onExtend,
  onSelectAll,
  onRequestDelete,
  onRequestRename,
  onRequestMenu,
  onEscape,
  rowNote,
  isLocked,
  onRowDragStart,
  footer,
  disabled,
  listRef,
}: B4mFileListProps) {
  const [focusId, setFocusId] = useState<string | null>(null);
  const rows = useRef(new Map<string, HTMLDivElement>());
  const groups = groupByDate(files, file => file.createdAt);
  const tabStop = files.some(file => file.id === focusId) ? focusId : (files[0]?.id ?? null);

  const focusAt = (index: number) => {
    const file = files[Math.max(0, Math.min(files.length - 1, index))];
    if (!file) return null;
    setFocusId(file.id);
    rows.current.get(file.id)?.focus();
    return file;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, file: AccountFile, index: number) => {
    const mod = isMac ? event.metaKey : event.ctrlKey;
    let handled = true;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const next = focusAt(index + (event.key === 'ArrowDown' ? 1 : -1));
      if (next && event.shiftKey && !disabled) onExtend?.(next);
    } else if (event.key === 'Home') focusAt(0);
    else if (event.key === 'End') focusAt(files.length - 1);
    else if (event.key === 'Enter') onActivate(file);
    else if (event.key === ' ') {
      if (!disabled) onToggle(file);
    } else if (mod && event.key.toLowerCase() === 'a' && onSelectAll) {
      if (!disabled) onSelectAll();
    } else if (event.key === 'Delete' || (isMac && event.metaKey && event.key === 'Backspace')) {
      if (!disabled && onRequestDelete) onRequestDelete(file);
      else handled = false;
    } else if (event.key === 'F2' && onRequestRename) {
      if (!disabled) onRequestRename(file);
    } else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
      if (onRequestMenu && !disabled) onRequestMenu(file, event.currentTarget);
      else handled = false;
    } else if (event.key === 'Escape' && onEscape) onEscape();
    else handled = false;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onClick = (event: MouseEvent, file: AccountFile) => {
    setFocusId(file.id);
    if (event.shiftKey && onExtend) {
      if (!disabled) onExtend(file);
    } else if (event.metaKey || event.ctrlKey) {
      if (!disabled) onToggle(file);
    } else onActivate(file);
  };

  let index = -1;
  return (
    <Box
      ref={listRef}
      role="listbox"
      aria-multiselectable="true"
      aria-label="Files"
      sx={{ outline: 'none' }}
      data-testid={`files-list-${mode}`}
    >
      {groups.map(group => (
        <Box key={group.label} role="group" aria-label={group.label} sx={{ pb: 1 }}>
          <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1, py: 0.5 }} aria-hidden>
            {group.label}
          </Typography>
          {group.rows.map(file => {
            index += 1;
            const rowIndex = index;
            const caption = safetyCaption(file) ?? rowNote?.(file) ?? null;
            const ticked = selected.has(file.id);
            const open = openId === file.id;
            const captionId = `file-caption-${file.id}`;
            return (
              <Stack
                key={file.id}
                ref={(node: HTMLDivElement | null) => {
                  if (node) rows.current.set(file.id, node);
                  else rows.current.delete(file.id);
                }}
                role="option"
                aria-selected={ticked}
                aria-disabled={caption ? true : undefined}
                aria-describedby={caption ? captionId : undefined}
                tabIndex={file.id === tabStop ? 0 : -1}
                direction="row"
                onKeyDown={event => onKeyDown(event, file, rowIndex)}
                onClick={event => onClick(event, file)}
                onFocus={() => setFocusId(file.id)}
                draggable={onRowDragStart ? true : undefined}
                onDragStart={onRowDragStart ? event => onRowDragStart(event, file) : undefined}
                sx={{
                  alignItems: 'center',
                  gap: 1,
                  px: 1,
                  py: 0.5,
                  borderRadius: 'sm',
                  cursor: 'pointer',
                  bgcolor: ticked ? 'primary.softBg' : open ? 'neutral.softBg' : undefined,
                  '&:hover': { bgcolor: ticked ? 'primary.softBg' : 'neutral.softHoverBg' },
                  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.500', outlineOffset: -2 },
                  '& .file-row-more': { visibility: 'hidden' },
                  '&:hover .file-row-more, &:focus-within .file-row-more': { visibility: 'visible' },
                }}
                data-testid={`file-row-${file.id}`}
              >
                <Checkbox
                  size="sm"
                  checked={ticked}
                  disabled={disabled || (isLocked?.(file) ?? false)}
                  slotProps={{ input: { tabIndex: -1, 'aria-label': `Select ${file.name}` } }}
                  onClick={event => event.stopPropagation()}
                  onChange={() => onToggle(file)}
                  data-testid={`file-row-check-${file.id}`}
                />
                <FileWell file={file} api={api} dim={!!caption} />
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography level="body-sm" noWrap title={file.name}>
                    {file.name}
                  </Typography>
                  <Typography
                    id={caption ? captionId : undefined}
                    level="body-xs"
                    textColor={caption ? 'warning.plainColor' : 'text.tertiary'}
                    noWrap
                    data-testid={`file-row-meta-${file.id}`}
                  >
                    {caption ?? fileMeta(file)}
                  </Typography>
                </Box>
                {onRequestMenu && (
                  <IconButton
                    className="file-row-more"
                    size="sm"
                    variant="plain"
                    color="neutral"
                    tabIndex={-1}
                    aria-label={`More for ${file.name}`}
                    disabled={disabled}
                    onClick={event => {
                      event.stopPropagation();
                      onRequestMenu(file, event.currentTarget);
                    }}
                    data-testid={`file-row-more-${file.id}`}
                  >
                    <MoreIcon />
                  </IconButton>
                )}
              </Stack>
            );
          })}
        </Box>
      ))}
      {footer}
    </Box>
  );
}
