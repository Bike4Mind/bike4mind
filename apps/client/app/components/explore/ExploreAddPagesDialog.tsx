import React, { useEffect, useId, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  IconButton,
  Modal,
  ModalClose,
  ModalDialog,
  Skeleton,
  Tooltip,
  Typography,
} from '@mui/joy';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import type { ExploreAddablePage, ExploreAudience } from '@bike4mind/common';
import { formatArtifactDate } from '@client/app/components/artifacts/library/artifactLibraryFormat';
import { isAudienceChangedError, useAddablePages, useAddPagesToExplore } from '@client/app/hooks/data/explore';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { getBrandName } from '@client/config/general';
import { ExploreThumbnail, NEW_TAB_LINK } from './ExploreCard';
import { formatCompactCount } from './exploreFormat';

const SKELETON_ROWS = 5;
const ADD_FAILED_MESSAGE = "Couldn't add your pages. Try again.";
const AUDIENCE_CHANGED_MESSAGE = 'Who can find pages in Explore has changed. Check it above, then add them again.';

const REFUSAL_STATUSES = new Set([403, 429]);

/** A refusal (a new account, a used-up publish allowance) says itself what to do; trying again would not help. */
function addErrorMessage(error: unknown): string {
  if (isAudienceChangedError(error)) return AUDIENCE_CHANGED_MESSAGE;
  if (!isAxiosError<{ error?: unknown } | undefined>(error)) return ADD_FAILED_MESSAGE;
  const reason = error.response?.data?.error;
  const refused = REFUSAL_STATUSES.has(error.response?.status ?? 0);
  return refused && typeof reason === 'string' ? reason : ADD_FAILED_MESSAGE;
}

const audienceText = (audience: ExploreAudience): string =>
  audience === 'everyone'
    ? 'Anyone can find the pages you pick, even without signing in. They show your name and avatar.'
    : `Anyone signed in to ${getBrandName()} can find the pages you pick. They show your name and avatar.`;

const pagesText = (count: number) => (count === 1 ? '1 page' : `${count.toLocaleString()} pages`);

const viewsText = (count: number) => (count === 1 ? '1 view' : `${formatCompactCount(count)} views`);

const rowSx = { display: 'flex', alignItems: 'center', gap: 1.75, px: 1.25, py: 1 } as const;
const thumbSx = { position: 'relative', flex: 'none', width: '5.5rem', aspectRatio: '16 / 10' } as const;

type PageRowProps = { page: ExploreAddablePage; checked: boolean; disabled: boolean; onToggle: () => void };

function PageRow({ page, checked, disabled, onToggle }: PageRowProps) {
  return (
    <Box
      component="li"
      data-testid="explore-add-pages-row"
      sx={{
        display: 'flex',
        alignItems: 'center',
        borderRadius: '0.625rem',
        bgcolor: checked ? 'primary.softBg' : undefined,
        '&:hover': { bgcolor: checked ? 'primary.softHoverBg' : 'background.level1' },
      }}
    >
      <Box component="label" sx={{ ...rowSx, flex: 1, minWidth: 0, cursor: disabled ? 'default' : 'pointer' }}>
        <Checkbox
          checked={checked}
          disabled={disabled}
          onChange={onToggle}
          slotProps={{ input: { 'data-testid': `explore-add-pages-checkbox-${page.publicId}` } }}
          sx={{ flexShrink: 0 }}
        />
        <Box sx={{ ...thumbSx, borderRadius: '0.375rem', overflow: 'hidden' }}>
          <ExploreThumbnail item={page} />
        </Box>
        <Box sx={{ minWidth: 0 }}>
          <Typography level="title-sm" textColor="text.primary" noWrap>
            {page.title}
          </Typography>
          <Typography level="body-xs" textColor="text.secondary" noWrap>
            {`Published ${formatArtifactDate(page.publishedAt)} \u00b7 ${viewsText(page.viewCount)}`}
          </Typography>
        </Box>
      </Box>
      <Tooltip title="Open page">
        <IconButton
          component="a"
          href={page.url}
          {...NEW_TAB_LINK}
          variant="plain"
          color="neutral"
          aria-label={`Open ${page.title} in a new tab`}
          data-testid={`explore-add-pages-open-${page.publicId}`}
          sx={{ flex: 'none', width: '2.5rem', height: '2.5rem' }}
        >
          <OpenInNewIcon />
        </IconButton>
      </Tooltip>
    </Box>
  );
}

function SkeletonRows() {
  return (
    <Box
      role="status"
      aria-label="Loading your pages"
      data-testid="explore-add-pages-loading"
      sx={{ px: 1.25, py: 0.75 }}
    >
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <Box key={index} sx={rowSx}>
          <Skeleton variant="rectangular" sx={{ width: '1.25rem', height: '1.25rem', borderRadius: 'xs' }} />
          <Skeleton variant="rectangular" sx={{ ...thumbSx, height: 'auto', borderRadius: '0.375rem' }} />
          <Skeleton variant="text" level="title-sm" sx={{ flex: 1 }} />
        </Box>
      ))}
    </Box>
  );
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 1.75,
        px: 2.5,
        py: 5,
      }}
    >
      {children}
    </Box>
  );
}

type PagePickerProps = {
  pages: ExploreAddablePage[];
  selected: ReadonlySet<string>;
  disabled: boolean;
  onChange: (selected: ReadonlySet<string>) => void;
};

function PagePicker({ pages, selected, disabled, onChange }: PagePickerProps) {
  const allSelected = selected.size === pages.length;
  const toggle = (publicId: string) => {
    const next = new Set(selected);
    if (!next.delete(publicId)) next.add(publicId);
    onChange(next);
  };
  return (
    <>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1.5,
          px: 2.5,
          py: 1.25,
          borderBlock: '1px solid',
          borderColor: 'divider',
        }}
      >
        <Checkbox
          label="Select all"
          checked={allSelected}
          indeterminate={selected.size > 0 && !allSelected}
          disabled={disabled}
          onChange={() => onChange(new Set(allSelected ? [] : pages.map(page => page.publicId)))}
          slotProps={{ input: { 'data-testid': 'explore-add-pages-select-all' } }}
          sx={{ fontSize: 'sm', fontWeight: 'lg' }}
        />
        <Typography
          level="body-sm"
          textColor="text.secondary"
          aria-live="polite"
          data-testid="explore-add-pages-selected"
          sx={{ ml: 'auto', fontVariantNumeric: 'tabular-nums' }}
        >
          {`${selected.size.toLocaleString()} of ${pages.length.toLocaleString()} selected`}
        </Typography>
      </Box>
      <Box
        component="ul"
        aria-label="Your pages"
        sx={{
          flex: '1 1 auto',
          minHeight: 0,
          m: 0,
          px: 1.25,
          py: 0.75,
          listStyle: 'none',
          overflowY: 'auto',
          ...scrollbarStyles,
        }}
      >
        {pages.map(page => (
          <PageRow
            key={page.publicId}
            page={page}
            checked={selected.has(page.publicId)}
            disabled={disabled}
            onToggle={() => toggle(page.publicId)}
          />
        ))}
      </Box>
    </>
  );
}

function addLabel(count: number, adding: boolean): string {
  if (adding) return 'Adding...';
  return count === 0 ? 'Add pages' : `Add ${pagesText(count)}`;
}

export type ExploreAddPagesDialogProps = {
  onClose: () => void;
  /** Some pages were added: how many of the ones shown are left. The dialog is done. */
  onAdded: (remaining: number) => void;
  /** Shows the newest pages in Explore. */
  onSeeAdded: () => void;
};

/** Lets an owner pick which of their public pages Explore shows. Mount it to open it: nothing starts ticked. */
export function ExploreAddPagesDialog({ onClose, onAdded, onSeeAdded }: ExploreAddPagesDialogProps) {
  const isMobile = useIsMobile();
  const titleId = useId();
  const audienceId = useId();
  const { data, isError, isFetching, refetch } = useAddablePages();
  const { mutateAsync, isPending: adding } = useAddPagesToExplore();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);

  // A reload can drop pages that were picked; only what is on screen counts.
  const pages = data?.pages ?? [];
  const selected = new Set(pages.map(page => page.publicId).filter(id => picked.has(id)));

  const busy = adding || isFetching;
  const shownAudience = isError ? undefined : data?.audience;

  // The button loses focus when it turns off to save; give it back so the keyboard can try again.
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (notice && !busy) confirmRef.current?.focus();
  }, [notice, busy]);

  const close = () => {
    if (!adding) onClose();
  };

  const add = async () => {
    if (!data || selected.size === 0) return;
    setNotice(null);
    try {
      const added = await mutateAsync({ publicIds: [...selected], audience: data.audience });
      if (added === 0) {
        setNotice(ADD_FAILED_MESSAGE);
        void refetch();
        return;
      }
      toast.success(`${pagesText(added)} added to Explore`, {
        action: { label: added === 1 ? 'See it' : 'See them', onClick: onSeeAdded },
      });
      onAdded(pages.length - added);
    } catch (error) {
      setNotice(addErrorMessage(error));
      if (isAudienceChangedError(error)) void refetch();
    }
  };

  const renderBody = () => {
    // Also after a failed reload: what was on screen may name the wrong audience.
    if (isError && !isFetching) {
      return (
        <Message>
          <Typography level="body-sm" role="alert">
            Couldn&apos;t load your pages. Check your connection and try again.
          </Typography>
          <Button
            variant="outlined"
            color="neutral"
            onClick={() => void refetch()}
            data-testid="explore-add-pages-retry-btn"
          >
            Try again
          </Button>
        </Message>
      );
    }
    if (!data) return <SkeletonRows />;
    if (pages.length === 0) {
      return (
        <Message>
          <Typography level="body-sm">You have no pages to add right now.</Typography>
        </Message>
      );
    }
    return <PagePicker pages={pages} selected={selected} disabled={adding} onChange={setPicked} />;
  };

  return (
    // ExplorePage moves focus on close: the button that opened this may go away once pages are added.
    <Modal open onClose={close} disableRestoreFocus>
      <ModalDialog
        layout={isMobile ? 'fullscreen' : 'center'}
        aria-labelledby={titleId}
        aria-describedby={shownAudience ? audienceId : undefined}
        data-testid="explore-add-pages-dialog"
        sx={{
          p: 0,
          gap: 0,
          overflow: 'hidden',
          ...(!isMobile && {
            width: 'min(36rem, calc(100vw - 2rem))',
            maxWidth: 'none',
            maxHeight: 'min(44rem, calc(100dvh - 2rem))',
            borderRadius: '1rem',
          }),
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 2, px: 2.5, pt: 2.5, pb: 1.75 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography id={titleId} level="title-lg" component="h2">
              Add your pages to Explore
            </Typography>
            {shownAudience ? (
              <Typography
                id={audienceId}
                aria-live="polite"
                level="body-sm"
                textColor="text.secondary"
                sx={{ mt: 0.75 }}
                data-testid="explore-add-pages-audience"
              >
                {audienceText(shownAudience)}
              </Typography>
            ) : (
              isFetching && <Skeleton variant="text" level="body-sm" sx={{ mt: 0.75 }} />
            )}
          </Box>
          <ModalClose
            aria-label="Close"
            disabled={adding}
            data-testid="explore-add-pages-close-btn"
            sx={{ position: 'static' }}
          />
        </Box>
        {notice && (
          <Alert
            role="alert"
            variant="soft"
            color="danger"
            size="sm"
            data-testid="explore-add-pages-notice"
            sx={{ mx: 2.5, mb: 1.5, flex: 'none' }}
          >
            {notice}
          </Alert>
        )}
        {renderBody()}
        <Box
          sx={{
            display: 'flex',
            flexWrap: { xs: 'wrap', sm: 'nowrap' },
            alignItems: 'center',
            gap: 1.5,
            mt: 'auto',
            px: 2.5,
            py: 1.75,
            borderTop: '1px solid',
            borderColor: 'divider',
          }}
        >
          <Typography level="body-xs" textColor="text.secondary" sx={{ flex: { xs: '1 1 100%', sm: 1 } }}>
            Only your public pages with no passphrase appear here.
          </Typography>
          <Button
            variant="plain"
            color="neutral"
            disabled={adding}
            onClick={close}
            data-testid="explore-add-pages-cancel-btn"
            sx={{ flex: { xs: 1, sm: 'none' } }}
          >
            Cancel
          </Button>
          <Button
            ref={confirmRef}
            disabled={selected.size === 0 || busy || isError}
            onClick={() => void add()}
            data-testid="explore-add-pages-confirm-btn"
            sx={{ flex: { xs: 1, sm: 'none' } }}
          >
            {addLabel(selected.size, adding)}
          </Button>
        </Box>
      </ModalDialog>
    </Modal>
  );
}
