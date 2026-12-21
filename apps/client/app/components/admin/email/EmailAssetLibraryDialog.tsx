import { useState, type KeyboardEvent } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  ListItemDecorator,
  MenuItem,
  Stack,
  Typography,
} from '@mui/joy';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import DeleteForeverIcon from '@mui/icons-material/DeleteForever';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { type EmailAssetListItem, isFullAdmin } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import { getErrorMessage } from '@client/app/utils/error';
import {
  ActionDialog,
  ADMIN_REASON_PRESETS,
  AdminDialog,
  AdminDialogFooter,
  EmptyState,
  ErrorState,
  FilterChip,
  LoadingState,
  RowActionsMenu,
} from '@client/app/components/admin/shared';
import EmailImageUploadButton, { type UploadedEmailImage } from './EmailImageUploadButton';

export interface EmailAssetPage {
  items: EmailAssetListItem[];
  nextCursor: string | null;
  products: string[];
}

/** The image the editor inserts: list items and fresh uploads both carry these. */
export type EmailLibraryImage = Pick<EmailAssetListItem, 'id' | 'url' | 'width'>;

type ImageSelection = { source: 'library'; id: string } | { source: 'upload'; id: string; image: EmailLibraryImage };

export const EMAIL_ASSETS_QUERY_KEY = ['admin', 'email-assets'] as const;

interface EmailAssetLibraryDialogProps {
  open: boolean;
  onClose: () => void;
  onInsert: (asset: EmailLibraryImage, alt: string) => void;
}

const fileNameOf = (asset: EmailAssetListItem) => asset.originalName ?? asset.key.split('/').pop() ?? asset.key;

const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

function AssetCard({
  asset,
  selected,
  onSelect,
  canDelete,
  onHide,
  onDelete,
}: {
  asset: EmailAssetListItem;
  selected: boolean;
  onSelect: () => void;
  canDelete: boolean;
  onHide: () => void;
  onDelete: () => void;
}) {
  const name = fileNameOf(asset);
  const selectable = !asset.purging;
  const onKeyDown = (event: KeyboardEvent) => {
    // Keys pressed in the card's actions menu bubble here through the React tree.
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect();
    }
  };
  return (
    <Box
      role={selectable ? 'button' : undefined}
      tabIndex={selectable ? 0 : undefined}
      aria-pressed={selectable ? selected : undefined}
      aria-label={selectable ? name : undefined}
      onClick={selectable ? onSelect : undefined}
      onKeyDown={selectable ? onKeyDown : undefined}
      data-testid="email-image-library-card"
      data-selected={selected}
      sx={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: 0.5,
        p: 1,
        minWidth: 0,
        cursor: selectable ? 'pointer' : 'default',
        borderRadius: '12px',
        border: selected ? '2px solid' : '1px solid',
        borderColor: selected ? 'primary.solidBg' : 'neutral.outlinedBorder',
        '&:focus-visible': { outline: '2px solid', outlineColor: 'focusVisible', outlineOffset: '2px' },
        '& [data-card-actions]': { opacity: selected || !selectable ? 1 : 0 },
        '&:hover [data-card-actions], &:focus-within [data-card-actions]': { opacity: 1 },
        '@media (hover: none)': { '& [data-card-actions]': { opacity: 1 } },
      }}
    >
      {selected && (
        <CheckCircleIcon
          data-testid="email-image-library-card-check"
          sx={{
            position: 'absolute',
            top: 6,
            right: 6,
            color: 'primary.solidBg',
            bgcolor: 'background.surface',
            borderRadius: '50%',
          }}
        />
      )}
      <Box
        sx={{
          aspectRatio: '4 / 3',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          bgcolor: 'background.level1',
          borderRadius: '8px',
          overflow: 'hidden',
        }}
      >
        {asset.purging ? (
          <Chip size="sm" color="warning" variant="soft">
            Deletion pending
          </Chip>
        ) : (
          <Box
            component="img"
            src={asset.url}
            alt=""
            loading="lazy"
            sx={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
          />
        )}
      </Box>
      <Stack direction="row" alignItems="center" gap={0.5} sx={{ minWidth: 0 }}>
        <Typography level="body-xs" fontFamily="code" noWrap title={name} sx={{ flex: 1, minWidth: 0 }}>
          {name}
        </Typography>
        <Box data-card-actions sx={{ '& button': { minWidth: '1.75rem', minHeight: '1.75rem' } }}>
          <RowActionsMenu
            testId="email-image-library-card-actions-btn"
            ariaLabel={`Image actions for ${name}`}
            stopRowClick
          >
            {selectable && (
              <MenuItem onClick={onHide} data-testid="email-image-library-hide-item">
                <ListItemDecorator>
                  <VisibilityOffIcon />
                </ListItemDecorator>
                Hide from library
              </MenuItem>
            )}
            {canDelete && (
              <MenuItem color="danger" onClick={onDelete} data-testid="email-image-library-delete-item">
                <ListItemDecorator>
                  <DeleteForeverIcon />
                </ListItemDecorator>
                {asset.purging ? 'Retry permanent deletion' : 'Delete permanently'}
              </MenuItem>
            )}
          </RowActionsMenu>
        </Box>
      </Stack>
      <Typography level="body-xs" textColor="text.tertiary">
        {`${asset.width} x ${asset.height} \u00b7 ${formatSize(asset.bytes)}`}
      </Typography>
      {(asset.large || asset.products.length > 0) && (
        <Stack direction="row" gap={0.5} flexWrap="wrap">
          {asset.large && (
            <Chip size="sm" color="warning" variant="soft" data-testid="email-image-library-large-tag">
              Large
            </Chip>
          )}
          {asset.products.map(product => (
            <Chip key={product} size="sm" color="neutral" variant="soft">
              {product}
            </Chip>
          ))}
        </Stack>
      )}
    </Box>
  );
}

export default function EmailAssetLibraryDialog({ open, onClose, onInsert }: EmailAssetLibraryDialogProps) {
  const queryClient = useQueryClient();
  const [product, setProduct] = useState<string | undefined>(undefined);
  const [selection, setSelection] = useState<ImageSelection | null>(null);
  const [alt, setAlt] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<EmailAssetListItem | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletingId = deleting?.id;
  const usage = useQuery({
    queryKey: ['email-asset-usage', deletingId],
    queryFn: async () => (await api.get<{ templateCount: number }>(`/api/admin/email/assets/${deletingId}/usage`)).data,
    enabled: !!deletingId,
  });
  const checkingUsage = usage.isPending || usage.isFetching;
  const templateCount = usage.isSuccess && !checkingUsage ? usage.data.templateCount : 0;
  const [hidden, setHidden] = useState<EmailAssetListItem | null>(null);
  const [undoPending, setUndoPending] = useState(false);
  const canDelete = isFullAdmin(useUser().currentUser);

  const query = useInfiniteQuery({
    queryKey: [...EMAIL_ASSETS_QUERY_KEY, canDelete, product ?? ''],
    queryFn: async ({ pageParam }) => {
      const params: Record<string, string> = {};
      if (product) params.product = product;
      if (pageParam) params.cursor = pageParam;
      return (await api.get<EmailAssetPage>('/api/admin/email/assets', { params })).data;
    },
    initialPageParam: null as string | null,
    getNextPageParam: lastPage => lastPage.nextCursor,
    enabled: open,
  });

  const assets = query.data?.pages.flatMap(page => page.items) ?? [];
  const products = query.data?.pages[0]?.products ?? [];
  const selectedAsset = assets.find(asset => asset.id === selection?.id);
  const uploadedImage = selection?.source === 'upload' ? selection.image : null;
  const selectedImage = selectedAsset?.purging ? null : (selectedAsset ?? uploadedImage);

  const handleUploaded = (_url: string, uploaded: UploadedEmailImage) => {
    const { id, url, width } = uploaded;
    setSelection({ source: 'upload', id, image: { id, url, width } });
    void queryClient.invalidateQueries({ queryKey: EMAIL_ASSETS_QUERY_KEY });
  };

  const removeFromCache = (id: string) => {
    queryClient.setQueriesData<InfiniteData<EmailAssetPage>>({ queryKey: EMAIL_ASSETS_QUERY_KEY }, data =>
      data
        ? { ...data, pages: data.pages.map(page => ({ ...page, items: page.items.filter(item => item.id !== id) })) }
        : data
    );
    setSelection(current => (current?.id === id ? null : current));
  };

  const hide = async (asset: EmailAssetListItem) => {
    setActionError(null);
    try {
      await api.delete(`/api/admin/email/assets/${asset.id}`);
    } catch (error) {
      setActionError(`The image could not be hidden. ${getErrorMessage(error)}`);
      return;
    }
    removeFromCache(asset.id);
    setHidden(asset);
  };

  const undoHide = async () => {
    if (!hidden) return;
    setUndoPending(true);
    setActionError(null);
    try {
      await api.post(`/api/admin/email/assets/${hidden.id}/restore`);
      setHidden(null);
      await queryClient.invalidateQueries({ queryKey: EMAIL_ASSETS_QUERY_KEY });
    } catch (error) {
      setActionError(`The image could not be restored. ${getErrorMessage(error)}`);
    } finally {
      setUndoPending(false);
    }
  };

  const openDelete = (asset: EmailAssetListItem) => {
    setDeleteError(null);
    setDeleting(asset);
  };

  const purge = async (reason: string) => {
    if (!deleting) return;
    setDeletePending(true);
    setDeleteError(null);
    setSelection(current => (current?.id === deleting.id ? null : current));
    try {
      await api.post(`/api/admin/email/assets/${deleting.id}/purge`, { reason });
      removeFromCache(deleting.id);
      setDeleting(null);
    } catch (error) {
      setDeleteError(`The image could not be deleted. ${getErrorMessage(error)}`);
      void queryClient.invalidateQueries({ queryKey: EMAIL_ASSETS_QUERY_KEY });
    } finally {
      setDeletePending(false);
    }
  };

  const close = () => {
    setSelection(null);
    setAlt('');
    setActionError(null);
    onClose();
  };

  const insert = () => {
    if (!selectedImage) return;
    const { id, url, width } = selectedImage;
    onInsert({ id, url, width }, alt.trim());
    close();
  };

  const uploadButton = <EmailImageUploadButton product={product} onUploaded={handleUploaded} />;

  let body: React.ReactNode;
  if (query.isPending) {
    body = <LoadingState label="Loading images" testId="email-image-library-loading" />;
  } else if (query.isError) {
    body = (
      <ErrorState
        message={`Images could not be loaded. ${getErrorMessage(query.error)}`}
        onRetry={() => void query.refetch()}
        retrying={query.isRefetching}
      />
    );
  } else if (assets.length === 0 && product) {
    body = (
      <EmptyState
        title="No images match this filter"
        description="Clear the filter to see every image in the library."
        action={
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => setProduct(undefined)}
            data-testid="email-image-library-clear-filters-btn"
          >
            Clear filters
          </Button>
        }
      />
    );
  } else if (assets.length === 0) {
    body = (
      <EmptyState
        title="No images yet"
        description="Images you upload for email templates appear here, ready to reuse."
        action={uploadButton}
      />
    );
  } else {
    body = (
      <Stack gap={2}>
        <Box
          data-testid="email-image-library-grid"
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(4, minmax(0, 1fr))' },
            gap: 2,
          }}
        >
          {assets.map(asset => (
            <AssetCard
              key={asset.id}
              asset={asset}
              selected={selectedImage?.id === asset.id}
              onSelect={() => setSelection({ source: 'library', id: asset.id })}
              canDelete={canDelete}
              onHide={() => void hide(asset)}
              onDelete={() => openDelete(asset)}
            />
          ))}
        </Box>
        {query.hasNextPage && (
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            loading={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
            data-testid="email-image-library-load-more-btn"
            sx={{ alignSelf: 'center' }}
          >
            Load more
          </Button>
        )}
      </Stack>
    );
  }

  return (
    <AdminDialog
      open={open}
      onClose={close}
      title="Email image library"
      width={760}
      data-testid="email-image-library-dialog"
      footer={
        <Stack gap={1.5} sx={{ pt: 1.5 }}>
          <FormControl>
            <FormLabel>Alt text</FormLabel>
            <Input
              value={alt}
              onChange={event => setAlt(event.target.value)}
              placeholder="Describe the image"
              slotProps={{ input: { 'data-testid': 'email-image-library-alt-input' } }}
            />
            <FormHelperText>Screen readers read this, and mail apps show it when images are blocked.</FormHelperText>
          </FormControl>
          <AdminDialogFooter>
            {!selectedImage && (
              <Typography level="body-xs" textColor="text.tertiary" sx={{ mr: 'auto' }}>
                Select an image to insert.
              </Typography>
            )}
            <Button variant="plain" color="neutral" onClick={close} data-testid="email-image-library-cancel-btn">
              Cancel
            </Button>
            <Button disabled={!selectedImage} onClick={insert} data-testid="email-image-library-insert-btn">
              Insert image
            </Button>
          </AdminDialogFooter>
        </Stack>
      }
    >
      <Stack gap={2}>
        <Stack direction="row" gap={1} alignItems="flex-start" justifyContent="space-between" flexWrap="wrap">
          <FilterChip
            id="email-image-library-product"
            label="Product"
            options={products.map(value => ({ value, label: value }))}
            value={product}
            onChange={value => {
              setProduct(value);
              setSelection(null);
            }}
          />
          {(assets.length > 0 || product) && uploadButton}
        </Stack>
        {hidden && (
          // Inline rather than the shared undo toast: the modal's focus trap keeps keyboard focus off a toast.
          <Alert
            color="neutral"
            variant="soft"
            data-testid="email-image-library-hidden-notice"
            endDecorator={
              <Button
                size="sm"
                variant="plain"
                loading={undoPending}
                onClick={() => void undoHide()}
                data-testid="email-image-library-undo-hide-btn"
              >
                Undo
              </Button>
            }
          >
            Image hidden from the library.
          </Alert>
        )}
        {actionError && (
          <Alert color="danger" variant="soft" data-testid="email-image-library-action-error">
            {actionError}
          </Alert>
        )}
        {body}
      </Stack>
      {deleting && (
        <ActionDialog
          open
          onClose={() => setDeleting(null)}
          title="Delete image permanently"
          description={`${fileNameOf(deleting)} is removed from storage. Once caches clear, it stops loading in templates and emails that use it.`}
          reasonPresets={ADMIN_REASON_PRESETS.emailAssetDelete}
          typedConfirm={{ expected: fileNameOf(deleting), noun: 'file name' }}
          confirmLabel="Delete permanently"
          tone="danger"
          pending={deletePending}
          blockedReason={checkingUsage ? 'Checking where this image is used.' : null}
          onConfirm={purge}
          data-testid="email-image-library-delete-dialog"
        >
          {usage.isError && !checkingUsage && (
            <Alert color="warning" variant="soft" data-testid="email-image-library-delete-usage-error">
              Could not check which templates use this image.
            </Alert>
          )}
          {templateCount > 0 && (
            <Alert color="warning" variant="soft" data-testid="email-image-library-delete-usage">
              Used in {templateCount} {templateCount === 1 ? 'template' : 'templates'}. Emails sent from{' '}
              {templateCount === 1 ? 'it' : 'them'} after this show a broken image.
            </Alert>
          )}
          {deleteError && (
            <Alert color="danger" variant="soft" data-testid="email-image-library-delete-error">
              {deleteError}
            </Alert>
          )}
        </ActionDialog>
      )}
    </AdminDialog>
  );
}
