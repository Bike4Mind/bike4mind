import { useEffect, useRef, useState, type FormEvent } from 'react';
import { styled } from '@mui/system';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import VideocamOutlinedIcon from '@mui/icons-material/VideocamOutlined';
import { Button, Dropdown, IconButton, Input, Menu, MenuButton, MenuItem, Stack, Typography } from '@mui/joy';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { toast } from 'sonner';
import {
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  studioFileMediaKind,
  type StudioCompositionSummaryResponse,
} from '@bike4mind/common';
import ConfirmationModal from '@client/app/components/common/ConfirmationModal';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import {
  compositionErrorMessage,
  useDeleteStudioComposition,
  useStudioComposition,
  useUpdateStudioComposition,
} from '@client/app/hooks/data/studioCompositions';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';
import { STUDIO_FOCUS_VISIBLE, studioColor, studioRadius } from '../design/studioTokens';
import { posterFileId } from './productionPoster';

// Styles the router Link through a wrapper: styled(Link) drops Link's typed `params`.
const Card = styled('li')({
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  borderRadius: studioRadius('md'),
  border: `1px solid ${studioColor('border')}`,
  background: studioColor('raised'),
  '&:hover': { background: studioColor('hover') },
  '& > a': {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minWidth: 0,
    borderRadius: 'inherit',
    color: 'inherit',
    textDecoration: 'none',
  },
  '& > a:focus-visible': STUDIO_FOCUS_VISIBLE,
});

const Poster = styled('div')({
  position: 'relative',
  width: '100%',
  aspectRatio: '16 / 9',
  overflow: 'hidden',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderTopLeftRadius: 'inherit',
  borderTopRightRadius: 'inherit',
  background: studioColor('sunken'),
  color: studioColor('text-muted'),
  // Out of flow, so the picture's own size never changes the card's height.
  '& > img': { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' },
});

const Details = styled('div')({
  display: 'flex',
  flexDirection: 'column',
  gap: '0.25rem',
  minWidth: 0,
  padding: '0.75rem',
});

const Title = styled('div')({
  fontWeight: 600,
  color: studioColor('text-strong'),
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

const updatedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// The Studio stage scrolls, not the window, and a rootMargin only widens the observer's own root.
const scrollParent = (element: Element): Element | null => {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
};

/** True from the first time the element comes within 200px of view. */
const useNearViewport = () => {
  const ref = useRef<HTMLLIElement>(null);
  const [isNear, setIsNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (isNear || !element) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) setIsNear(true);
      },
      { root: scrollParent(element), rootMargin: '200px' }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [isNear]);
  return { ref, isNear };
};

/** The poster's image URL, or undefined while there is none to show. */
const usePosterUrl = (composition: StudioCompositionSummaryResponse, enabled: boolean) => {
  const detail = useStudioComposition(composition.id, { enabled });
  const { refetch } = detail;
  // The list can learn of an edit (another tab, the desktop) that the cached production predates.
  const listVersion = composition.updatedAt.getTime();
  const isOutdated = detail.data !== undefined && detail.data.updatedAt.getTime() < listVersion;
  useEffect(() => {
    if (enabled && isOutdated) void refetch();
  }, [enabled, isOutdated, listVersion, refetch]);

  const fileId = detail.data ? posterFileId(detail.data) : null;
  const file = useQuery({
    queryKey: fabFileKeys.doc(fileId ?? ''),
    queryFn: () => getFabFileByIdFromServer(fileId as string),
    enabled: enabled && fileId !== null,
  });
  if (!fileId || !file.data || studioFileMediaKind(file.data.mimeType) !== 'image') return undefined;
  return file.data.presignedUrl ?? file.data.fileUrl;
};

/** One production on the home grid: the card opens it, its menu renames or deletes it. */
const ProductionCard = ({ composition }: { composition: StudioCompositionSummaryResponse }) => {
  const [isRenaming, setIsRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(composition.title);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [failedUrl, setFailedUrl] = useState<string>();
  const update = useUpdateStudioComposition(composition.id);
  const remove = useDeleteStudioComposition();
  const { ref, isNear } = useNearViewport();
  // Off once deleting, so the removed production is not requested again before the card goes.
  const posterUrl = usePosterUrl(composition, isNear && !remove.isPending && !remove.isSuccess);
  const testId = `productions-row-${composition.id}`;

  const saveRename = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draftTitle.trim();
    if (!trimmed || trimmed === composition.title) {
      setIsRenaming(false);
      return;
    }
    update.mutate(
      { title: trimmed },
      {
        onSuccess: () => setIsRenaming(false),
        onError: error => toast.error(compositionErrorMessage(error)),
      }
    );
  };

  const poster = (
    <Poster>
      {posterUrl && posterUrl !== failedUrl ? (
        <img src={posterUrl} alt="" onError={() => setFailedUrl(posterUrl)} data-testid={`${testId}-poster`} />
      ) : (
        <VideocamOutlinedIcon sx={{ fontSize: '2rem' }} data-testid={`${testId}-poster-placeholder`} />
      )}
    </Poster>
  );
  const meta = (
    <Typography level="body-xs" noWrap sx={{ color: studioColor('text-muted') }}>
      {STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[composition.template].label} - Updated{' '}
      {updatedFormat.format(composition.updatedAt)}
    </Typography>
  );

  return (
    <Card ref={ref} data-testid={testId}>
      {isRenaming ? (
        <>
          {poster}
          <Details>
            <form onSubmit={saveRename}>
              <Stack spacing={1}>
                <Input
                  size="sm"
                  autoFocus
                  value={draftTitle}
                  onChange={event => setDraftTitle(event.target.value)}
                  slotProps={{
                    input: {
                      maxLength: STUDIO_COMPOSITION_LIMITS.titleMaxLength,
                      'aria-label': 'New title',
                      'data-testid': `${testId}-rename-input`,
                    },
                  }}
                />
                <Stack direction="row" spacing={0.5}>
                  <Button size="sm" type="submit" loading={update.isPending} data-testid={`${testId}-rename-save-btn`}>
                    Save
                  </Button>
                  <Button
                    size="sm"
                    variant="plain"
                    onClick={() => setIsRenaming(false)}
                    data-testid={`${testId}-rename-cancel-btn`}
                  >
                    Cancel
                  </Button>
                </Stack>
              </Stack>
            </form>
            {meta}
          </Details>
        </>
      ) : (
        <>
          <Link
            to="/studio/productions/$compositionId"
            params={{ compositionId: composition.id }}
            data-testid={`${testId}-open-link`}
          >
            {poster}
            <Details>
              <Title title={composition.title}>{composition.title}</Title>
              {meta}
            </Details>
          </Link>
          <Dropdown>
            <MenuButton
              slots={{ root: IconButton }}
              slotProps={{
                root: {
                  size: 'sm',
                  variant: 'outlined',
                  color: 'neutral',
                  'aria-label': `Actions for ${composition.title}`,
                  sx: {
                    position: 'absolute',
                    top: '0.5rem',
                    right: '0.5rem',
                    color: studioColor('text'),
                    borderColor: studioColor('border'),
                    backgroundColor: studioColor('raised'),
                    '&:hover': { backgroundColor: studioColor('hover') },
                    '&:focus-visible': STUDIO_FOCUS_VISIBLE,
                  },
                },
              }}
              data-testid={`${testId}-menu-btn`}
            >
              <MoreVertIcon />
            </MenuButton>
            <Menu size="sm" placement="bottom-end">
              <MenuItem
                onClick={() => {
                  setDraftTitle(composition.title);
                  setIsRenaming(true);
                }}
                data-testid={`${testId}-rename-btn`}
              >
                Rename
              </MenuItem>
              <MenuItem color="danger" onClick={() => setIsConfirmingDelete(true)} data-testid={`${testId}-delete-btn`}>
                Delete
              </MenuItem>
            </Menu>
          </Dropdown>
        </>
      )}
      <ConfirmationModal
        open={isConfirmingDelete}
        onClose={() => setIsConfirmingDelete(false)}
        onConfirm={async () => {
          await remove.mutateAsync(composition.id);
          setIsConfirmingDelete(false);
        }}
        loading={remove.isPending}
        title="Delete production?"
        description={`"${composition.title}" will be deleted. The Library files it uses are kept.`}
        confirmText="Delete"
        confirmColor="danger"
      />
    </Card>
  );
};

export default ProductionCard;
