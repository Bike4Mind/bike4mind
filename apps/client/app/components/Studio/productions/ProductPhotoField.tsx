import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Button, LinearProgress, Stack, Typography } from '@mui/joy';
import FileUploadOutlinedIcon from '@mui/icons-material/FileUploadOutlined';
import { useQueryClient } from '@tanstack/react-query';
import { KnowledgeType } from '@bike4mind/common';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { createFabFileOnServerWithUpload } from '@client/app/utils/filesAPICalls';
import LibraryThumb from './LibraryThumb';
import { useLibraryPicker } from './useLibraryPicker';

export type ProductPhoto = { id: string; fileName: string };

const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const ACCEPT = 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp';

type ProductPhotoFieldProps = {
  fileId: string | null;
  thumbSize?: number;
  disabled?: boolean;
  pickLabels: { empty: string; set: string };
  onChange: (photo: ProductPhoto | null) => void;
  /** Thumb `<prefix>`, pick `<prefix>-btn`, upload `<prefix>-upload-btn` / `-input` / `-progress` / `-error`. */
  testIdPrefix: string;
  /** Overrides the pick button's `<prefix>-btn` id where an older one must stay. */
  pickTestId?: string;
  onBusyChange?: (busy: boolean) => void;
};

/**
 * A product photo picked from the Library or uploaded from this computer. The upload goes through the same
 * createFabFile + presigned PUT path as every other user upload, so the file lands in the Library too.
 */
const ProductPhotoField = ({
  fileId,
  thumbSize = 72,
  disabled = false,
  pickLabels,
  onChange,
  testIdPrefix,
  pickTestId,
  onBusyChange,
}: ProductPhotoFieldProps) => {
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const queryClient = useQueryClient();
  const { pick, picker } = useLibraryPicker();
  const uploading = progress !== null;

  useEffect(() => () => abortRef.current?.abort(), []);

  const choose = (photo: ProductPhoto | null) => {
    setError(null);
    onChange(photo);
  };

  const setBusy = (busy: boolean) => {
    setProgress(busy ? 0 : null);
    onBusyChange?.(busy);
  };

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Cleared so picking the same file again still fires a change.
    event.target.value = '';
    if (!file) return;
    if (!ACCEPTED_TYPES.has(file.type)) {
      setError('Choose a PNG, JPG or WebP image.');
      return;
    }
    setError(null);
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const created = await createFabFileOnServerWithUpload(
        { type: KnowledgeType.FILE, fileName: file.name, mimeType: file.type, fileSize: file.size },
        file,
        controller.signal,
        (loaded, total) => total > 0 && setProgress(Math.round((loaded / total) * 100))
      );
      if (controller.signal.aborted) return;
      queryClient.setQueryData(fabFileKeys.doc(created.id), created);
      void queryClient.invalidateQueries({ queryKey: fabFileKeys.all });
      onChange({ id: created.id, fileName: created.fileName });
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(cause instanceof Error && cause.message ? cause.message : 'The upload failed. Try again.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      abortRef.current = null;
    }
  };

  return (
    <Stack spacing={0.75}>
      <Stack direction="row" spacing={1} alignItems="center" useFlexGap flexWrap="wrap">
        {fileId && (
          <LibraryThumb
            fileId={fileId}
            size={thumbSize}
            testId={testIdPrefix}
            onRemove={disabled || uploading ? undefined : () => choose(null)}
          />
        )}
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={disabled || uploading}
          onClick={() =>
            pick({
              filter: { mode: 'locked', type: 'image' },
              onPicked: ([file]) => file && choose({ id: file.id, fileName: file.fileName }),
            })
          }
          data-testid={pickTestId ?? `${testIdPrefix}-btn`}
        >
          {fileId ? pickLabels.set : pickLabels.empty}
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          startDecorator={<FileUploadOutlinedIcon fontSize="small" />}
          loading={uploading}
          loadingPosition="start"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
          data-testid={`${testIdPrefix}-upload-btn`}
        >
          {fileId ? 'Upload a replacement' : 'Upload from this computer'}
        </Button>
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPT}
          hidden
          onChange={event => void upload(event)}
          data-testid={`${testIdPrefix}-upload-input`}
        />
      </Stack>
      {uploading && (
        <Stack spacing={0.5} sx={{ maxWidth: 280 }} data-testid={`${testIdPrefix}-upload-progress`}>
          <Typography level="body-xs">Uploading the photo... {progress}%</Typography>
          <LinearProgress size="sm" determinate value={progress} aria-label="Upload progress" />
        </Stack>
      )}
      {error && (
        <Typography level="body-xs" color="danger" role="alert" data-testid={`${testIdPrefix}-upload-error`}>
          {error}
        </Typography>
      )}
      {picker}
    </Stack>
  );
};

export default ProductPhotoField;
