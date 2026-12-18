import { useRef, useState } from 'react';
import { Alert, Box, Button } from '@mui/joy';
import ImageIcon from '@mui/icons-material/Image';
import { api } from '@client/app/contexts/ApiContext';
import { getErrorMessage } from '@client/app/utils/error';

// Mirrors the server allowlist and cap in pages/api/admin/email/assets.ts; the server is authoritative.
export const EMAIL_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const EMAIL_IMAGE_MAX_BYTES = 1024 * 1024;

interface EmailImageUploadButtonProps {
  onUploaded: (url: string) => void;
}

export default function EmailImageUploadButton({ onUploaded }: EmailImageUploadButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFile = async (file: File) => {
    setError(null);
    if (!EMAIL_IMAGE_TYPES.includes(file.type)) {
      setError('Choose a PNG, JPEG, GIF or WebP image. SVG is not supported in email.');
      return;
    }
    if (file.size > EMAIL_IMAGE_MAX_BYTES) {
      setError('Image is larger than 1 MB.');
      return;
    }
    setUploading(true);
    try {
      const response = await api.post<{ url: string }>('/api/admin/email/assets', file, {
        headers: { 'Content-Type': file.type },
      });
      onUploaded(response.data.url);
    } catch (err) {
      setError(getErrorMessage(err));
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
    </Box>
  );
}
