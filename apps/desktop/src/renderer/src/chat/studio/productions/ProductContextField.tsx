import { useEffect, useRef, useState, type DragEvent } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ProductionDetail, ProductionsApi } from '@shared/productions';
import { CloseIcon } from '../../icons';
import { studioColor } from '../design/studioTokens';
import { LibraryThumb } from './LibraryThumb';
import { ProjectReview, type LocalProjectUse } from './ProjectReview';

export type ContextFile = { fileId: string; name: string; image: boolean };

type ContextApi = Pick<
  ProductionsApi,
  'image' | 'addContext' | 'clearLinkedFolder' | 'linkedFolder' | 'projectScan' | 'importProject'
>;

/** Product context for Direct: one control for files and a folder, by native dialog or drop, with a removable list. */
export function ProductContextField({
  productionId,
  api,
  disabled = false,
  files,
  localUse,
  onChange,
  onBusyChange,
  onProjectBrief,
  onProjectImported,
  onFolderChange,
}: {
  productionId: string;
  api: ContextApi;
  disabled?: boolean;
  /** Held by the parent, so a remount (the editor reloads after a project import) keeps what was dropped. */
  files: ContextFile[];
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
  const [folder, setFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const live = useRef(true);
  const addContext = (api as Partial<ContextApi> | undefined)?.addContext;
  const readFolder = (api as Partial<ContextApi> | undefined)?.linkedFolder;

  useEffect(() => {
    live.current = true;
    void readFolder?.({ id: productionId }).then(result => {
      if (live.current && result.ok) setFolder(result.value);
    });
    return () => {
      live.current = false;
    };
  }, [readFolder, productionId]);

  const working = busy || projectBusy;
  useEffect(() => {
    onBusyChange?.(working);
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
        updateFiles([...files, ...result.value.files.filter(file => !known.has(file.fileId))]);
        if (result.value.folder) {
          setFolder(result.value.folder);
          onFolderChange?.(result.value.folder);
        }
        const [first] = result.value.skipped;
        if (first) {
          const more = result.value.skipped.length - 1;
          setError(`${first.name}: ${first.reason}${more > 0 ? ` (and ${more} more skipped)` : ''}`);
        }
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
    setFolder(null);
    onFolderChange?.(null);
    await api.clearLinkedFolder?.({ id: productionId });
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
        border: '1px dashed',
        borderColor: dragging ? studioColor('accent') : 'transparent',
        borderRadius: 'sm',
        p: 0.5,
        mx: -0.5,
      }}
      data-testid="studio-production-direct-context-field"
    >
      <Stack direction="row" spacing={1} alignItems="center">
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          loading={busy}
          disabled={disabled || projectBusy}
          onClick={() => void add()}
          data-testid="studio-production-direct-context-add-btn"
        >
          Add files or a folder
        </Button>
        <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
          or drop them here
        </Typography>
      </Stack>
      {(files.length > 0 || folder) && (
        <Stack spacing={0.5} data-testid="studio-production-direct-context-list">
          {folder && (
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography level="body-xs" sx={{ flex: 1, wordBreak: 'break-all' }}>
                {`Folder: ${folder}`}
              </Typography>
              <IconButton
                size="sm"
                variant="plain"
                disabled={disabled || working}
                aria-label="Remove folder"
                onClick={() => void removeFolder()}
                data-testid="studio-production-direct-context-folder-remove-btn"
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
                  testId={`studio-production-direct-context-thumb-${file.fileId}`}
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
                disabled={disabled || busy}
                aria-label={`Remove ${file.name}`}
                onClick={() => updateFiles(files.filter(other => other.fileId !== file.fileId))}
                data-testid={`studio-production-direct-context-remove-${file.fileId}-btn`}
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
          data-testid="studio-production-direct-context-progress"
        >
          Adding...
        </Typography>
      )}
      {error && (
        <Typography
          level="body-xs"
          sx={{ color: studioColor('danger') }}
          data-testid="studio-production-direct-context-error"
        >
          {error}
        </Typography>
      )}
    </Stack>
  );
}
