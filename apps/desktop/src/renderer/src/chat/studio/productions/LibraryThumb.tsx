import { useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import type { ProductionsApi } from '@shared/productions';
import { CloseIcon, ImageIcon } from '../../icons';
import { studioColor, studioFocusSx, studioRadius } from '../design/studioTokens';
import { call } from './useProductions';

type ImageState = { status: 'loading' } | { status: 'ready'; url: string } | { status: 'none' };

/** A Library image's local copy; a failure or a file that is not downloadable yet shows the placeholder. */
export function useLibraryImage(api: Pick<ProductionsApi, 'image'>, fileId: string): ImageState {
  const [state, setState] = useState<ImageState>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    void call(() => api.image({ fileId })).then(result => {
      if (!live) return;
      setState(result.ok && result.value ? { status: 'ready', url: result.value.url } : { status: 'none' });
    });
    return () => {
      live = false;
    };
  }, [api, fileId]);
  return state;
}

export function LibraryThumb({
  api,
  fileId,
  label,
  size = 72,
  selected = false,
  onClick,
  onRemove,
  disabled = false,
  testId,
}: {
  api: Pick<ProductionsApi, 'image'>;
  fileId: string;
  label: string;
  size?: number;
  selected?: boolean;
  onClick?: () => void;
  onRemove?: () => void;
  disabled?: boolean;
  testId: string;
}) {
  const image = useLibraryImage(api, fileId);
  return (
    <Box sx={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <Box
        component={onClick ? 'button' : 'div'}
        type={onClick ? 'button' : undefined}
        onClick={onClick}
        disabled={onClick ? disabled : undefined}
        title={label}
        aria-label={onClick ? label : undefined}
        aria-pressed={onClick ? selected : undefined}
        sx={{
          ...studioFocusSx,
          width: '100%',
          height: '100%',
          p: 0,
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: onClick && !disabled ? 'pointer' : 'default',
          borderRadius: studioRadius('md'),
          border: `2px solid ${selected ? studioColor('accent') : studioColor('hairline')}`,
          bgcolor: studioColor('sunken'),
          color: studioColor('text-muted'),
        }}
        data-testid={testId}
        data-selected={selected}
      >
        {image.status === 'ready' ? (
          <Box component="img" src={image.url} alt="" sx={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        ) : image.status === 'none' ? (
          <ImageIcon />
        ) : null}
      </Box>
      {onRemove && (
        <IconButton
          size="sm"
          variant="solid"
          color="neutral"
          aria-label={`Remove ${label}`}
          onClick={onRemove}
          disabled={disabled}
          sx={{ position: 'absolute', top: -6, right: -6, minWidth: 20, minHeight: 20, borderRadius: '50%' }}
          data-testid={`${testId}-remove-btn`}
        >
          <CloseIcon />
        </IconButton>
      )}
    </Box>
  );
}
