import { useEffect, useRef, useState, type DragEvent } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  DIRECT_CONTEXT_DOCUMENT_LIMIT,
  DIRECT_CONTEXT_IMAGE_LIMIT,
  type ProductionDetail,
  type ProductionsApi,
} from '@shared/productions';
import { CloseIcon } from '../../icons';
import { studioColor } from '../design/studioTokens';
import { LibraryThumb } from './LibraryThumb';
import { ProjectReview, type LocalProjectUse } from './ProjectReview';
import { call } from './useProductions';

export type ContextFile = { fileId: string; name: string; image: boolean };

type ContextApi = Pick<ProductionsApi, 'image' | 'addContext' | 'clearLinkedFolder' | 'projectScan' | 'importProject'>;

/** Product context for Direct: one control for files and a folder, by native dialog or drop, with a removable list. */
export function ProductContextField({
  idPrefix = 'studio-production-direct',
  productionId,
  api,
  disabled = false,
  files,
  folder,
  localUse,
  onChange,
  onBusyChange,
  onProjectBrief,
  onProjectImported,
  onFolderChange,
}: {
  idPrefix?: string;
  productionId: string;
  api: ContextApi;
  disabled?: boolean;
  /** Held by the parent, so a remount (the editor reloads after a project import) keeps what was dropped. */
  files: ContextFile[];
  folder: string | null;
  /** What local clips take from the linked folder; absent when nothing visual runs locally. */
  localUse?: LocalProjectUse;
  onChange: (files: ContextFile[]) => void;
  onBusyChange?: (busy: boolean) => void;
  /** Takes the brief text the user accepted from the linked folder's scan; without it the review is not shown. */
  onProjectBrief?: (brief: string) => void;
  onProjectImported?: (detail: ProductionDetail) => void;
  /** Hears a folder linked or removed here. */
  onFolderChange?: (folder: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const live = useRef(true);
  const addContext = (api as Partial<ContextApi> | undefined)?.addContext;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, [productionId]);

  const working = busy || projectBusy;
  useEffect(() => {
    onBusyChange?.(working);
    return () => onBusyChange?.(false);
  }, [onBusyChange, working]);

  if (!addContext) return null;

  const updateFiles = (next: ContextFile[]) => onChange(next);

  const add = async (paths?: string[]) => {
    setBusy(true);
    setError(null);
    try {
      const result = await addContext({ id: productionId, ...(paths ? { paths } : {}) });
      if (!live.current) return;
      if (!result.ok) {
        setError(result.error.message || 'Adding the files failed.');
      } else if (result.value) {
        const known = new Set(files.map(file => file.fileId));
        const next = [...files];
        let images = files.filter(file => file.image).length;
        let documents = files.length - images;
        let excess = 0;
        for (const file of result.value.files) {
          if (known.has(file.fileId)) continue;
          known.add(file.fileId);
          if (file.image ? images >= DIRECT_CONTEXT_IMAGE_LIMIT : documents >= DIRECT_CONTEXT_DOCUMENT_LIMIT) {
            excess += 1;
            continue;
          }
          next.push(file);
          if (file.image) images += 1;
          else documents += 1;
        }
        if (next.length !== files.length) updateFiles(next);
        if (result.value.folder) onFolderChange?.(result.value.folder);
        const [first] = result.value.skipped;
        const skipped = first
          ? `${first.name}: ${first.reason}${result.value.skipped.length > 1 ? ` (and ${result.value.skipped.length - 1} more skipped)` : ''}`
          : '';
        const limit =
          excess > 0
            ? `Direct accepts up to ${DIRECT_CONTEXT_IMAGE_LIMIT} images and ${DIRECT_CONTEXT_DOCUMENT_LIMIT} other files. Extra uploads are in Files.`
            : '';
        setError([skipped, limit].filter(Boolean).join(' ') || null);
      }
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : 'Adding the files failed.');
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (disabled || working) return;
    const paths = Array.from(event.dataTransfer.files)
      .map(file => window.b4m.files.pathFor(file))
      .filter(Boolean);
    if (paths.length > 0) void add(paths);
  };

  const removeFolder = async () => {
    const clear = api.clearLinkedFolder;
    if (!clear) return;
    setBusy(true);
    setError(null);
    const result = await call(() => clear({ id: productionId }));
    if (!live.current) return;
    setBusy(false);
    if (result.ok) onFolderChange?.(null);
    else setError(result.error.message);
  };

  return (
    <Stack
      spacing={0.75}
      onDragOver={event => {
        event.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      sx={{
        outline: '1px dashed',
        outlineColor: dragging ? studioColor('accent') : 'transparent',
        outlineOffset: '0.25rem',
        borderRadius: 'sm',
      }}
      data-testid={`${idPrefix}-context-field`}
    >
      <Stack direction="row" spacing={1} alignItems="center">
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          loading={busy}
          disabled={disabled || projectBusy}
          onClick={() => void add()}
          data-testid={`${idPrefix}-context-add-btn`}
        >
          Add files or a folder
        </Button>
        <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
          or drop them here
        </Typography>
      </Stack>
      <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
        Files upload to your account. The director's model can receive text and images from a linked folder.
      </Typography>
      {(files.length > 0 || folder) && (
        <Stack spacing={0.5} data-testid={`${idPrefix}-context-list`}>
          {folder && (
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography level="body-xs" sx={{ flex: 1, wordBreak: 'break-all' }}>
                {`Folder: ${folder}`}
              </Typography>
              <IconButton
                size="sm"
                variant="plain"
                disabled={disabled || working || !api.clearLinkedFolder}
                aria-label="Remove folder"
                onClick={() => void removeFolder()}
                data-testid={`${idPrefix}-context-folder-remove-btn`}
              >
                <CloseIcon />
              </IconButton>
            </Stack>
          )}
          {files.map(file => (
            <Stack key={file.fileId} direction="row" spacing={1} alignItems="center">
              {file.image ? (
                <LibraryThumb
                  api={api}
                  fileId={file.fileId}
                  label={file.name}
                  size={32}
                  testId={`${idPrefix}-context-thumb-${file.fileId}`}
                />
              ) : (
                <Box sx={{ width: 32, textAlign: 'center' }}>
                  <Typography level="body-xs">FILE</Typography>
                </Box>
              )}
              <Typography level="body-xs" sx={{ flex: 1, wordBreak: 'break-all' }}>
                {file.name}
              </Typography>
              <IconButton
                size="sm"
                variant="plain"
                disabled={disabled || working}
                aria-label={`Remove ${file.name}`}
                onClick={() => updateFiles(files.filter(other => other.fileId !== file.fileId))}
                data-testid={`${idPrefix}-context-remove-${file.fileId}-btn`}
              >
                <CloseIcon />
              </IconButton>
            </Stack>
          ))}
        </Stack>
      )}
      {folder && onProjectBrief && (
        <ProjectReview
          productionId={productionId}
          folder={folder}
          api={api}
          disabled={disabled || busy}
          {...(localUse ? { localUse } : {})}
          onBrief={onProjectBrief}
          {...(onProjectImported ? { onImported: onProjectImported } : {})}
          onBusyChange={setProjectBusy}
        />
      )}
      {busy && (
        <Typography
          level="body-xs"
          sx={{ color: studioColor('text-muted') }}
          data-testid={`${idPrefix}-context-progress`}
        >
          Adding...
        </Typography>
      )}
      {error && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid={`${idPrefix}-context-error`}>
          {error}
        </Typography>
      )}
    </Stack>
  );
}
