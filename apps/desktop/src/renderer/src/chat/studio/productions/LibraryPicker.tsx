import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import DialogActions from '@mui/joy/DialogActions';
import DialogTitle from '@mui/joy/DialogTitle';
import Input from '@mui/joy/Input';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ProductionLibraryImage, ProductionsApi } from '@shared/productions';
import { SearchIcon } from '../../icons';
import { studioColor } from '../design/studioTokens';
import { LibraryThumb } from './LibraryThumb';
import { call } from './useProductions';

export type LibraryPickRequest = {
  title: string;
  multiple: boolean;
  onPicked: (images: ProductionLibraryImage[]) => void;
};

const SEARCH_DELAY_MS = 300;

type ListState =
  { status: 'loading' } | { status: 'ready'; images: ProductionLibraryImage[] } | { status: 'error'; message: string };

function LibraryPickerDialog({
  api,
  request,
  onClose,
}: {
  api: Pick<ProductionsApi, 'libraryImages' | 'image'>;
  request: LibraryPickRequest;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [selected, setSelected] = useState<ProductionLibraryImage[]>([]);
  const [run, setRun] = useState(0);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let live = true;
    setList({ status: 'loading' });
    void call(() => api.libraryImages(search ? { query: search } : {})).then(result => {
      if (!live) return;
      setList(
        result.ok ? { status: 'ready', images: result.value } : { status: 'error', message: result.error.message }
      );
    });
    return () => {
      live = false;
    };
  }, [api, search, run]);

  const toggle = (image: ProductionLibraryImage) =>
    setSelected(previous =>
      previous.some(item => item.id === image.id)
        ? previous.filter(item => item.id !== image.id)
        : request.multiple
          ? [...previous, image]
          : [image]
    );

  let body: ReactNode;
  if (list.status === 'loading') {
    body = (
      <Stack alignItems="center" sx={{ py: 4 }}>
        <CircularProgress size="sm" />
      </Stack>
    );
  } else if (list.status === 'error') {
    body = (
      <Stack spacing={1} alignItems="flex-start" data-testid="production-library-picker-error">
        <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
          {list.message}
        </Typography>
        <Button size="sm" variant="outlined" color="neutral" onClick={() => setRun(v => v + 1)}>
          Try again
        </Button>
      </Stack>
    );
  } else if (list.images.length === 0) {
    body = (
      <Typography
        level="body-sm"
        sx={{ color: studioColor('text-secondary'), py: 2 }}
        data-testid="production-library-picker-empty"
      >
        {search ? 'No images match that name.' : 'No images in your Library yet. Generate some in Studio first.'}
      </Typography>
    );
  } else {
    body = (
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.25, maxHeight: 360, overflowY: 'auto', p: 0.5 }}>
        {list.images.map(image => (
          <LibraryThumb
            key={image.id}
            api={api}
            fileId={image.id}
            label={image.fileName}
            size={88}
            selected={selected.some(item => item.id === image.id)}
            onClick={() => toggle(image)}
            testId={`production-library-picker-item-${image.id}`}
          />
        ))}
      </Box>
    );
  }

  return (
    <Modal open onClose={onClose}>
      <ModalDialog sx={{ width: 560, maxWidth: '95vw' }} data-testid="production-library-picker">
        <DialogTitle>{request.title}</DialogTitle>
        <Input
          size="sm"
          value={query}
          placeholder="Search by name"
          startDecorator={<SearchIcon />}
          onChange={event => setQuery(event.target.value)}
          slotProps={{ input: { maxLength: 200, 'aria-label': 'Search your Library images' } }}
          data-testid="production-library-picker-search-input"
        />
        {body}
        <DialogActions>
          <Button
            size="sm"
            disabled={selected.length === 0}
            onClick={() => {
              request.onPicked(selected);
              onClose();
            }}
            sx={{ bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
            data-testid="production-library-picker-add-btn"
          >
            {request.multiple && selected.length > 1 ? `Add ${selected.length} images` : 'Add'}
          </Button>
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={onClose}
            data-testid="production-library-picker-cancel-btn"
          >
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

/** Picks images from the account's Library; render `picker` once in the panel that calls `pick`. */
export function useLibraryPicker(api: Pick<ProductionsApi, 'libraryImages' | 'image'>): {
  pick: (request: LibraryPickRequest) => void;
  picker: ReactNode;
} {
  const [request, setRequest] = useState<LibraryPickRequest | null>(null);
  const pick = useCallback((next: LibraryPickRequest) => setRequest(next), []);
  const picker = request ? <LibraryPickerDialog api={api} request={request} onClose={() => setRequest(null)} /> : null;
  return { pick, picker };
}
