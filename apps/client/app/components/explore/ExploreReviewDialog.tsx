import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createLink } from '@tanstack/react-router';
import { Alert, Box, Button, Checkbox, Link, Modal, ModalClose, ModalDialog, Typography } from '@mui/joy';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import PublicOutlinedIcon from '@mui/icons-material/PublicOutlined';
import { toast } from 'sonner';
import {
  ELISION_PUBLISH_BODY,
  ELISION_PUBLISH_TITLE,
  type ExploreAudience,
  type ExploreSuggestionReview,
} from '@bike4mind/common';
import { detectElidedSafe } from '@bike4mind/server-utils/app/utils/artifactParser';
import { useUser } from '@client/app/contexts/UserContext';
import { useAddPagesToExplore } from '@client/app/hooks/data/explore';
import { fetchExploreAudience, fetchSuggestionReview } from '@client/app/hooks/data/exploreSuggestions';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { openInNewTab } from '@client/app/utils/externalLinks';
import { getBrandName } from '@client/config/general';
import { ExploreReviewPreview, PreviewLoading } from './ExploreReviewPreview';
import { listPublished, publishReviewed, type PublishedPage, type PublishOutcome } from './publishReviewed';

const PREVIEW_FAILED = "Couldn't show a preview, so it can't be published from here.";
const NOTICES = {
  artifactChanged: 'This artifact changed since you opened it. Look over the new version, then confirm again.',
  audienceChanged: 'Who can find pages in Explore has changed. Check it below, then confirm again.',
  gone: "This artifact changed and can't be published from here anymore.",
  unknown: "Couldn't tell whether this was published. Open the artifact to check.",
  notListed: 'Published, but not added to Explore.',
} as const;

type Notice = { text: string; offerArtifact?: boolean };

const failedNotice = ({ stillPrivate, reason }: Extract<PublishOutcome, { kind: 'failed' }>): Notice =>
  stillPrivate
    ? { text: `Couldn't publish this. It's still private. ${reason ?? 'Try again.'}` }
    : { text: NOTICES.unknown, offerArtifact: true };

const notListedNotice = ({ audienceChanged, reason }: Extract<PublishOutcome, { kind: 'unlisted' }>): Notice => ({
  text: [NOTICES.notListed, audienceChanged ? NOTICES.audienceChanged : reason].filter(Boolean).join(' '),
});

const findersText = (audience: ExploreAudience): string =>
  `Anyone${audience === 'everyone' ? '' : ` signed in to ${getBrandName()}`} can find it in Explore, shown with your name and avatar.`;

/** The version on screen. A new `load` starts its preview over, even when the content is the same. */
type Shown = { load: number; review: ExploreSuggestionReview };

function useReviewed(artifactId: string) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [preview, setPreview] = useState<'loading' | 'ready' | 'failed'>('loading');
  const show = useCallback((review: ExploreSuggestionReview) => {
    setPreview('loading');
    setShown(previous => ({ load: (previous?.load ?? 0) + 1, review }));
  }, []);
  useEffect(() => {
    let active = true;
    fetchSuggestionReview(artifactId).then(
      review => active && show(review),
      error => {
        console.warn('Could not load an artifact to review', error);
        if (active) setPreview('failed');
      }
    );
    return () => {
      active = false;
    };
  }, [artifactId, show]);
  const setAudience = useCallback(
    (audience: ExploreAudience) =>
      setShown(previous => previous && { ...previous, review: { ...previous.review, audience } }),
    []
  );
  // An app that breaks after it was drawn stays failed until its preview is loaded again.
  const onReady = useCallback(() => setPreview(state => (state === 'loading' ? 'ready' : state)), []);
  const onPreviewError = useCallback(() => setPreview('failed'), []);
  return { shown, preview, show, setAudience, onReady, onPreviewError };
}

const RouterLink = createLink(Link);

function OpenArtifactLink({ artifactId, onClick }: { artifactId: string; onClick: () => void }) {
  return (
    <RouterLink
      to="/artifacts/$id"
      params={{ id: artifactId }}
      onClick={onClick}
      data-testid="explore-review-open-artifact"
      sx={{ fontSize: 'sm', fontWeight: 'lg' }}
    >
      Open artifact
    </RouterLink>
  );
}

function Fact({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <Box component="li" sx={{ display: 'flex', gap: 1.25, '& svg': { flex: 'none', color: 'text.secondary' } }}>
      {icon}
      <Typography level="body-sm" textColor="text.primary">
        {children}
      </Typography>
    </Box>
  );
}

export type ExploreReviewDialogProps = {
  artifactId: string;
  title: string;
  onClose: () => void;
  /** The artifact has a page now, in Explore or not. */
  onPublished: () => void;
  /** Hands over to the full publish dialog, with the version that was on screen. */
  onMoreOptions: (review: ExploreSuggestionReview) => void;
};

/**
 * The owner's look at one private artifact before it is published: the artifact running, who will see it, and a
 * check for private information that starts empty every time. Mount it to open it.
 */
export function ExploreReviewDialog({
  artifactId,
  title,
  onClose,
  onPublished,
  onMoreOptions,
}: ExploreReviewDialogProps) {
  const isMobile = useIsMobile();
  const titleId = useId();
  const introId = useId();
  const userId = useUser(state => state.currentUser?.id);
  const { mutateAsync: addToExplore } = useAddPagesToExplore();
  const { shown, preview, show, setAudience, onReady, onPreviewError } = useReviewed(artifactId);
  const [checked, setChecked] = useState(false);
  const [incompleteAccepted, setIncompleteAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [page, setPage] = useState<PublishedPage | null>(null);
  // An earlier try ended without saying whether it made a page.
  const [mayBeOut, setMayBeOut] = useState(false);

  const review = shown?.review;
  const looksIncomplete = useMemo(() => !!review && !!detectElidedSafe(review.content, review.type), [review]);
  const confirmed = checked && (!looksIncomplete || incompleteAccepted);
  // Once it is out only the Explore listing is left, and that does not depend on the preview.
  const canPublish = !!review && !!userId && !busy && !gone && confirmed && (!!page || preview === 'ready');

  // The button loses focus when it turns off to publish; the notice takes it, so the keyboard goes on from there.
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice && !busy) noticeRef.current?.focus();
  }, [notice, busy]);

  const close = () => {
    if (!busy) onClose();
  };

  const askAgain = () => {
    setChecked(false);
    setIncompleteAccepted(false);
  };

  const finish = async (outcome: PublishOutcome) => {
    switch (outcome.kind) {
      case 'listed':
        toast.success('Published to Explore', {
          action: { label: 'View page', onClick: () => openInNewTab(outcome.page.url) },
        });
        onPublished();
        onClose();
        return;
      case 'unlisted':
        if (!page) onPublished();
        setPage(outcome.page);
        setNotice(notListedNotice(outcome));
        if (outcome.audienceChanged) {
          askAgain();
          // Still the old audience if this fails: the server refuses it again, and it is read again.
          await fetchExploreAudience().then(setAudience, error =>
            console.warn('Could not read who finds pages in Explore', error)
          );
        }
        return;
      case 'changed':
        askAgain();
        if (outcome.what === 'artifact') show(outcome.current);
        else setAudience(outcome.current.audience);
        setNotice({ text: outcome.what === 'artifact' ? NOTICES.artifactChanged : NOTICES.audienceChanged });
        return;
      case 'gone':
        setGone(true);
        setNotice({ text: NOTICES.gone, offerArtifact: true });
        return;
      case 'failed':
        setMayBeOut(!outcome.stillPrivate);
        setNotice(failedNotice(outcome));
    }
  };

  const publish = async () => {
    if (!review || !userId || !canPublish) return;
    setBusy(true);
    setNotice(null);
    try {
      await finish(
        page
          ? await listPublished(page, review.audience, addToExplore)
          : await publishReviewed(review, String(userId), addToExplore, mayBeOut)
      );
    } finally {
      setBusy(false);
    }
  };

  const publishLabel = page ? 'Try again' : 'Publish to Explore';

  return (
    // What opened this moves focus on close: publishing takes the button that did away.
    <Modal open onClose={close} disableRestoreFocus>
      <ModalDialog
        layout={isMobile ? 'fullscreen' : 'center'}
        aria-labelledby={titleId}
        aria-describedby={page ? undefined : introId}
        data-testid="explore-review-dialog"
        sx={{
          p: 0,
          gap: 0,
          overflowY: 'auto',
          ...(!isMobile && {
            width: 'min(52rem, calc(100vw - 2rem))',
            maxWidth: 'none',
            maxHeight: 'min(44rem, calc(100dvh - 2rem))',
            borderRadius: '1rem',
          }),
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 2, px: 2.5, pt: 2.5, pb: 1.75 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography id={titleId} level="title-lg" component="h2" sx={{ overflowWrap: 'anywhere' }}>
              {review?.title ?? title}
            </Typography>
            {!page && (
              <Typography id={introId} level="body-sm" textColor="text.secondary" sx={{ mt: 0.75 }}>
                Private now. Look it over before you publish it.
              </Typography>
            )}
          </Box>
          <ModalClose
            aria-label="Close"
            disabled={busy}
            data-testid="explore-review-close-btn"
            sx={{ position: 'static' }}
          />
        </Box>
        {notice && (
          <Alert
            ref={noticeRef}
            role="alert"
            tabIndex={-1}
            variant="soft"
            color="danger"
            size="sm"
            data-testid="explore-review-notice"
            sx={{ mx: 2.5, mb: 1.5, flex: 'none', flexWrap: 'wrap' }}
          >
            {notice.text}
            {notice.offerArtifact && <OpenArtifactLink artifactId={artifactId} onClick={onClose} />}
          </Alert>
        )}
        <Box
          role="region"
          aria-label={`Preview of ${review?.title ?? title}`}
          tabIndex={0}
          data-testid="explore-review-preview"
          sx={{
            position: 'relative',
            flex: isMobile ? '1 0 12rem' : '0 1 19rem',
            minHeight: '9rem',
            mx: 2.5,
            border: '1px solid',
            borderColor: 'divider',
            borderRadius: '0.625rem',
            overflow: 'hidden',
          }}
        >
          {preview === 'failed' ? (
            <Box
              role="alert"
              data-testid="explore-review-preview-failed"
              sx={{
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 1.5,
                p: 2.5,
                textAlign: 'center',
              }}
            >
              <Typography level="body-sm">{PREVIEW_FAILED}</Typography>
              <OpenArtifactLink artifactId={artifactId} onClick={onClose} />
            </Box>
          ) : shown ? (
            <ExploreReviewPreview
              key={shown.load}
              review={shown.review}
              ready={preview === 'ready'}
              onReady={onReady}
              onError={onPreviewError}
            />
          ) : (
            <PreviewLoading />
          )}
        </Box>
        <Box
          component="ul"
          aria-label="Who will see it"
          aria-live="polite"
          data-testid="explore-review-facts"
          sx={{ listStyle: 'none', m: 0, px: 2.5, pt: 2, pb: 0.5, display: 'grid', gap: 1.25 }}
        >
          <Fact icon={<PublicOutlinedIcon />}>Anyone with the link can open it, even without signing in.</Fact>
          {review && <Fact icon={<ExploreOutlinedIcon />}>{findersText(review.audience)}</Fact>}
        </Box>
        {looksIncomplete && !page && (
          <Alert
            color="warning"
            variant="soft"
            data-testid="explore-review-incomplete"
            sx={{ mx: 2.5, mt: 1.5, flex: 'none', flexDirection: 'column', alignItems: 'flex-start', gap: 1 }}
          >
            <Typography level="title-sm">{ELISION_PUBLISH_TITLE}</Typography>
            <Typography level="body-sm">{ELISION_PUBLISH_BODY}</Typography>
            <Checkbox
              size="sm"
              label="Publish anyway"
              checked={incompleteAccepted}
              disabled={busy}
              onChange={event => setIncompleteAccepted(event.target.checked)}
              slotProps={{ input: { 'data-testid': 'explore-review-incomplete-ack' } }}
            />
          </Alert>
        )}
        <Box
          component="label"
          sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, px: 2.5, pt: 1.5, pb: 2, cursor: 'pointer' }}
        >
          <Checkbox
            checked={checked}
            disabled={busy || gone || (!page && preview !== 'ready')}
            onChange={event => setChecked(event.target.checked)}
            slotProps={{ input: { 'data-testid': 'explore-review-checked' } }}
            sx={{ flexShrink: 0 }}
          />
          <Box>
            <Typography level="title-sm" component="span" textColor="text.primary">
              I&apos;ve checked it for private information
            </Typography>
            <Typography level="body-xs" component="span" textColor="text.secondary" sx={{ display: 'block' }}>
              Names, customer details, internal numbers, passwords or keys.
            </Typography>
          </Box>
        </Box>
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
          {!page && (
            <Button
              variant="plain"
              size="sm"
              // Also publishes what is on screen, so it needs the same look at it first.
              disabled={!review || busy || gone || mayBeOut || preview !== 'ready'}
              onClick={() => review && onMoreOptions(review)}
              data-testid="explore-review-more-options-btn"
              sx={{
                flex: { xs: '1 1 100%', sm: 'none' },
                px: 0,
                '&:hover, &:active': { bgcolor: 'transparent', textDecoration: 'underline' },
              }}
            >
              More publishing options
            </Button>
          )}
          <Button
            variant="plain"
            color="neutral"
            disabled={busy}
            onClick={close}
            data-testid="explore-review-cancel-btn"
            sx={{ flex: { xs: 1, sm: 'none' }, ml: { sm: 'auto' } }}
          >
            {page ? 'Close' : 'Keep private'}
          </Button>
          <Button
            disabled={!canPublish}
            onClick={() => void publish()}
            data-testid="explore-review-publish-btn"
            sx={{ flex: { xs: 1, sm: 'none' } }}
          >
            {busy ? 'Publishing...' : publishLabel}
          </Button>
        </Box>
      </ModalDialog>
    </Modal>
  );
}
