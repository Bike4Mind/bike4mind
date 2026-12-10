import { useState } from 'react';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ProductionsApi } from '@shared/productions';
import { studioColor } from '../design/studioTokens';
import { LibraryThumb } from './LibraryThumb';
import { useLibraryPicker } from './LibraryPicker';

export type ProductPhotoTestIds = { thumb: string; pick: string; upload: string; progress: string; error: string };

/** A product photo picked from the Library or uploaded from this computer; the upload is hidden without the bridge. */
export function ProductPhotoField({
  api,
  fileId,
  label,
  thumbSize,
  disabled = false,
  pickLabels,
  onChange,
  testIds,
  onBusyChange,
}: {
  api: Pick<ProductionsApi, 'libraryImages' | 'image' | 'uploadImage'>;
  fileId: string | null;
  label: string;
  thumbSize: number;
  disabled?: boolean;
  pickLabels: { empty: string; set: string };
  onChange: (photo: { id: string; fileName: string } | null) => void;
  testIds: ProductPhotoTestIds;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { pick, picker } = useLibraryPicker(api);
  // The preload bridge can be absent (tests, an older preload); then only the Library pick is offered.
  const uploadImage = (api as Partial<typeof api> | undefined)?.uploadImage;

  const choose = (photo: { id: string; fileName: string } | null) => {
    setError(null);
    onChange(photo);
  };

  const upload = async () => {
    if (!uploadImage) return;
    setUploading(true);
    onBusyChange?.(true);
    setError(null);
    try {
      const result = await uploadImage();
      if (!result.ok) setError(result.error.message || 'The upload failed.');
      else if (result.value) onChange({ id: result.value.fileId, fileName: result.value.name });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The upload failed.');
    } finally {
      setUploading(false);
      onBusyChange?.(false);
    }
  };

  return (
    <Stack spacing={0.5}>
      <Stack direction="row" spacing={1} alignItems="center" useFlexGap flexWrap="wrap">
        {fileId && (
          <LibraryThumb
            api={api}
            fileId={fileId}
            label={label}
            size={thumbSize}
            onRemove={disabled || uploading ? undefined : () => choose(null)}
            testId={testIds.thumb}
          />
        )}
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={disabled || uploading}
          onClick={() =>
            pick({
              title: 'Choose the product photo',
              multiple: false,
              onPicked: ([image]) => image && choose({ id: image.id, fileName: image.fileName }),
            })
          }
          data-testid={testIds.pick}
        >
          {fileId ? pickLabels.set : pickLabels.empty}
        </Button>
        {uploadImage && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            loading={uploading}
            disabled={disabled}
            onClick={() => void upload()}
            data-testid={testIds.upload}
          >
            {fileId ? 'Upload a replacement' : 'Upload from this computer'}
          </Button>
        )}
      </Stack>
      {uploading && (
        <Typography level="body-xs" sx={{ color: studioColor('text-muted') }} data-testid={testIds.progress}>
          Uploading the photo...
        </Typography>
      )}
      {error && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid={testIds.error}>
          {error}
        </Typography>
      )}
      {picker}
    </Stack>
  );
}
