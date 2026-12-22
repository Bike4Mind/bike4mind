import { useRef, useState } from 'react';
import { Alert, Box, Button } from '@mui/joy';
import ImageIcon from '@mui/icons-material/Image';
import { api } from '@client/app/contexts/ApiContext';
import { getErrorMessage } from '@client/app/utils/error';

// Mirrors the server allowlist and cap in pages/api/admin/email/assets.ts; the server is authoritative.
export const EMAIL_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif'];
export const EMAIL_IMAGE_MAX_BYTES = 1024 * 1024;
// Must stay in sync with EMAIL_IMAGE_WARN_BYTES in apps/client/server/email/emailAssetImage.ts.
export const EMAIL_IMAGE_WARN_BYTES = 200 * 1024;

const uploadErrorMessage = (err: unknown): string => {
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  if (status === 422) return 'This image was blocked by content moderation. Choose a different image.';
  if (status === 503) return "Images can't be checked right now. Try again in a few minutes.";
  return getErrorMessage(err);
};

export interface UploadedEmailImage {
  id: string;
  key: string;
  url: string;
  bytes: number;
  width: number;
  height: number;
  sizeWarning: boolean;
  deduped: boolean;
}

interface EmailImageUploadButtonProps {
  onUploaded: (url: string, asset: UploadedEmailImage) => void;
  /** Product tag the upload is filed under in the email image library. */
  product?: string;
}

export default function EmailImageUploadButton({ onUploaded, product }: EmailImageUploadButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const handleFile = async (file: File) => {
    setError(null);
    setWarning(null);
    if (!EMAIL_IMAGE_TYPES.includes(file.type)) {
      setError('Choose a PNG, JPEG or GIF image. SVG and WebP are not supported in email.');
      return;
    }
    if (file.size > EMAIL_IMAGE_MAX_BYTES) {
      setError('Image is larger than 1 MB.');
      return;
    }
    setUploading(true);
    try {
      const response = await api.post<UploadedEmailImage>('/api/admin/email/assets', file, {
        headers: { 'Content-Type': file.type },
        params: { name: file.name, ...(product ? { product } : {}) },
      });
      onUploaded(response.data.url, response.data);
      if (response.data.sizeWarning) {
        setWarning(
          `This image is ${Math.ceil(response.data.bytes / 1024)} KB. Images over ${EMAIL_IMAGE_WARN_BYTES / 1024} KB load slowly in email. Compress it if you can.`
        );
      }
    } catch (err) {
      setError(uploadErrorMessage(err));
    } finally {
      setUploading(false);
    }
  };

  return (
    <Box>
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={EMAIL_IMAGE_TYPES.join(',')}
        data-testid="email-image-upload-input"
        onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void handleFile(file);
        }}
      />
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        startDecorator={<ImageIcon />}
        loading={uploading}
        disabled={uploading}
        onClick={() => inputRef.current?.click()}
        data-testid="email-image-upload-btn"
      >
        Upload image
      </Button>
      {error && (
        <Alert color="danger" size="sm" sx={{ mt: 1 }} data-testid="email-image-upload-error">
          {error}
        </Alert>
      )}
      {warning && (
        <Alert color="warning" size="sm" sx={{ mt: 1 }} data-testid="email-image-upload-warning">
          {warning}
        </Alert>
      )}
    </Box>
  );
}
