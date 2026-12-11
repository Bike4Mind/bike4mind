import { useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import CircularProgress from '@mui/joy/CircularProgress';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import type {
  StudioDeliverable,
  StudioImageDeliverable,
  StudioReviewStatus,
  StudioSocialCopy,
} from '@bike4mind/common';
import type { MarketingApi } from '@shared/marketing';
import type { ProductionDetail, ProductionsApi } from '@shared/productions';
import { ipcErrorDetail } from '../../ipcErrorDetail';
import { studioColor, studioMicroLabelSx, studioPanelSx, studioRadius } from '../design/studioTokens';
import { useRenderMedia } from './useProductions';

const PLATFORMS: ReadonlyArray<{ key: keyof StudioSocialCopy; label: string }> = [
  { key: 'x', label: 'X' },
  { key: 'linkedin', label: 'LinkedIn' },
  { key: 'instagram', label: 'Instagram' },
  { key: 'tiktok', label: 'TikTok' },
];

/** 9:16 first: it is the primary cut. */
const ASPECT_ORDER: ReadonlyArray<StudioDeliverable['aspectRatio']> = ['9:16', '16:9'];

/** 1:1 first for a single image post, then 4:5. */
const STILL_ASPECT_ORDER: ReadonlyArray<StudioDeliverable['aspectRatio']> = ['1:1', '4:5'];

const aspectTestId = (aspectRatio: string) => aspectRatio.replace(':', 'x');

const cssAspect = (aspectRatio: string) => aspectRatio.replace(':', ' / ');

/** `preferred` aspects first, then any other in stored order: an unexpected aspect is shown, never dropped. */
function byAspect<Deliverable extends StudioDeliverable>(
  deliverables: readonly Deliverable[],
  preferred: ReadonlyArray<StudioDeliverable['aspectRatio']>
): Deliverable[] {
  return [
    ...preferred.flatMap(aspectRatio => deliverables.filter(deliverable => deliverable.aspectRatio === aspectRatio)),
    ...deliverables.filter(deliverable => !preferred.includes(deliverable.aspectRatio)),
  ];
}

const isImage = (deliverable: StudioDeliverable): deliverable is StudioImageDeliverable => deliverable.kind === 'image';

const humanize = (value: string) => value.replace(/[-_]/g, ' ');

function Panel({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <Stack spacing={1.25} sx={{ ...studioPanelSx, p: 2 }} data-testid={testId}>
      <Typography sx={studioMicroLabelSx}>{label}</Typography>
      {children}
    </Stack>
  );
}

/** One finished cut: the video with its poster frame. Nothing autoplays. */
function DeliverablePlayer({
  productions,
  deliverable,
}: {
  productions: Pick<ProductionsApi, 'media'>;
  deliverable: StudioDeliverable;
}) {
  const video = useRenderMedia(productions, deliverable.fileId);
  const poster = useRenderMedia(productions, deliverable.posterFileId ?? null);
  const testId = `product-draft-player-${aspectTestId(deliverable.aspectRatio)}`;
  const vertical = deliverable.aspectRatio === '9:16';

  return (
    <Stack
      spacing={0.75}
      sx={{
        minWidth: 0,
        maxWidth: '100%',
        // The vertical cut keeps a fixed column; the wide one takes the rest of the row and shrinks with it.
        ...(vertical
          ? { width: { xs: '100%', md: 240 }, flex: { md: '0 0 auto' } }
          : { width: '100%', flex: { md: '1 1 0' } }),
      }}
      data-testid={`${testId}-tile`}
    >
      <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
        {deliverable.aspectRatio}
      </Typography>
      {video.status === 'ready' ? (
        <Box
          component="video"
          src={video.media.url}
          poster={poster.status === 'ready' ? poster.media.url : undefined}
          controls
          preload="metadata"
          aria-label={`${deliverable.aspectRatio} cut`}
          sx={{
            display: 'block',
            width: '100%',
            maxWidth: '100%',
            aspectRatio: vertical ? '9 / 16' : '16 / 9',
            maxHeight: vertical ? 420 : 320,
            borderRadius: studioRadius('md'),
            bgcolor: studioColor('sunken'),
          }}
          data-testid={testId}
        />
      ) : video.status === 'error' ? (
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
            {video.message}
          </Typography>
          <Button size="sm" variant="plain" color="neutral" onClick={video.retry}>
            Retry
          </Button>
        </Stack>
      ) : (
        <Stack direction="row" spacing={1} alignItems="center" data-testid={`${testId}-loading`}>
          <CircularProgress size="sm" />
          <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
            Loading the video...
          </Typography>
        </Stack>
      )}
    </Stack>
  );
}

/** One finished still: an image post at one aspect, or one carousel frame. */
function StillTile({
  productions,
  deliverable,
  label,
  testId,
}: {
  productions: Pick<ProductionsApi, 'media'>;
  deliverable: StudioImageDeliverable;
  label: string;
  testId: string;
}) {
  const image = useRenderMedia(productions, deliverable.fileId);

  return (
    <Stack
      spacing={0.75}
      sx={{ minWidth: 0, width: { xs: '100%', md: 240 }, flex: { md: '0 0 auto' } }}
      data-testid={testId}
    >
      <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
        {label}
      </Typography>
      {image.status === 'ready' ? (
        <Box
          component="img"
          src={image.media.url}
          alt={label}
          sx={{
            display: 'block',
            width: '100%',
            aspectRatio: cssAspect(deliverable.aspectRatio),
            objectFit: 'contain',
            borderRadius: studioRadius('md'),
            bgcolor: studioColor('sunken'),
          }}
          data-testid={`${testId}-image`}
        />
      ) : image.status === 'error' ? (
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
            {image.message}
          </Typography>
          <Button size="sm" variant="plain" color="neutral" onClick={image.retry}>
            Retry
          </Button>
        </Stack>
      ) : (
        <Stack direction="row" spacing={1} alignItems="center" data-testid={`${testId}-loading`}>
          <CircularProgress size="sm" />
          <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
            Loading the image...
          </Typography>
        </Stack>
      )}
    </Stack>
  );
}

/**
 * The stills of an image or carousel draft. Frames with an order are the carousel, shown as a numbered strip in
 * that order; the rest are single-image tiles side by side, 1:1 then 4:5.
 */
function StillDeliverables({
  productions,
  stills,
}: {
  productions: Pick<ProductionsApi, 'media'>;
  stills: readonly StudioImageDeliverable[];
}) {
  const frames = stills
    .filter(still => still.order !== undefined)
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  const singles = byAspect(
    stills.filter(still => still.order === undefined),
    STILL_ASPECT_ORDER
  );

  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      {singles.length > 0 && (
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems="flex-start" sx={{ minWidth: 0 }}>
          {singles.map(still => (
            <StillTile
              key={still.fileId}
              productions={productions}
              deliverable={still}
              label={still.aspectRatio}
              testId={`product-story-image-tile-${aspectTestId(still.aspectRatio)}`}
            />
          ))}
        </Stack>
      )}
      {frames.length > 0 && (
        <Stack
          direction="row"
          spacing={2}
          alignItems="flex-start"
          sx={{ minWidth: 0, overflowX: 'auto', pb: 0.5 }}
          data-testid="product-story-carousel"
        >
          {frames.map((frame, index) => (
            <StillTile
              key={frame.fileId}
              productions={productions}
              deliverable={frame}
              label={`Frame ${index + 1} of ${frames.length} - ${frame.aspectRatio}`}
              testId={`product-story-carousel-frame-${index + 1}`}
            />
          ))}
        </Stack>
      )}
    </Stack>
  );
}

function CaptionCopy({ socialCopy }: { socialCopy: StudioSocialCopy }) {
  const [copied, setCopied] = useState<keyof StudioSocialCopy | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const present = PLATFORMS.filter(platform => !!socialCopy[platform.key]);
  if (present.length === 0) return null;

  const copy = async (key: keyof StudioSocialCopy, text: string) => {
    setFailure(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
    } catch (error) {
      setCopied(null);
      setFailure(`Could not copy. ${ipcErrorDetail(error)}`);
    }
  };

  return (
    <Panel label="Captions" testId="product-draft-captions">
      {present.map(({ key, label }) => {
        const text = socialCopy[key] ?? '';
        return (
          <Stack key={key} spacing={0.5}>
            <Stack direction="row" alignItems="center" spacing={1}>
              <Typography level="title-sm" sx={{ color: studioColor('text-strong'), flex: 1 }}>
                {label}
              </Typography>
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                onClick={() => void copy(key, text)}
                data-testid={`product-draft-copy-${key}`}
              >
                {copied === key ? 'Copied' : `Copy ${label} caption`}
              </Button>
            </Stack>
            <Typography
              level="body-sm"
              sx={{ color: studioColor('text-secondary'), whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
            >
              {text}
            </Typography>
          </Stack>
        );
      })}
      {failure && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }} data-testid="product-draft-copy-error">
          {failure}
        </Typography>
      )}
    </Panel>
  );
}

const FORMAT_LABEL: Record<NonNullable<NonNullable<ProductionDetail['source']>['format']>, string> = {
  video: 'Video',
  image: 'Image post',
  carousel: 'Carousel',
};

function SourceLine({ source }: { source: NonNullable<ProductionDetail['source']> }) {
  // The renderer is not given the product's remote, so a PR number is shown as text, never a link.
  const parts = [
    source.prNumber ? `PR #${source.prNumber}` : null,
    humanize(source.angle),
    source.format && source.format !== 'video' ? FORMAT_LABEL[source.format] : null,
    source.costCredits !== undefined ? `${source.costCredits} credits` : null,
  ].filter((part): part is string => part !== null);
  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      flexWrap="wrap"
      useFlexGap
      data-testid="product-draft-source"
    >
      <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
        {parts.join(' - ')}
      </Typography>
      {source.footage === 'rebuilt' && (
        <Chip size="sm" variant="soft" color="warning" data-testid="product-draft-rebuilt-chip">
          Rebuilt footage - not the real app
        </Chip>
      )}
    </Stack>
  );
}

type Decision = { kind: 'approved'; folder?: string } | { kind: 'rejected' } | { kind: 'redone' };

const DECIDED_LABEL: Record<StudioReviewStatus, string> = {
  needs_review: 'Needs review',
  approved: 'Approved',
  rejected: 'Rejected',
};

function ReviewActions({
  marketing,
  productionId,
  onDecided,
}: {
  marketing: MarketingApi;
  productionId: string;
  onDecided?: () => void;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);

  const run = async (
    send: () => Promise<{ ok: boolean; message?: string; value?: { folder?: string } }>,
    done: (value?: { folder?: string }) => Decision
  ) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await send();
      if (!result.ok) {
        setMessage(result.message ?? 'It did not work.');
        return;
      }
      setDecision(done(result.value));
      onDecided?.();
    } catch (error) {
      setMessage(ipcErrorDetail(error));
    } finally {
      setBusy(false);
    }
  };

  const trimmed = note.trim();
  const approve = () =>
    run(
      () => marketing.decide({ productionId, decision: 'approve' }),
      value => ({ kind: 'approved', folder: value?.folder })
    );
  const reject = () =>
    run(
      () => marketing.decide({ productionId, decision: 'reject', ...(trimmed ? { note: trimmed } : {}) }),
      () => ({ kind: 'rejected' })
    );
  // The redo cap is not exposed to the renderer, so the button stays enabled and shows the refusal main returns.
  const redo = () =>
    run(
      () => marketing.redo({ productionId, note: trimmed }),
      () => ({ kind: 'redone' })
    );

  if (decision) {
    return (
      <Panel label="Review" testId="product-draft-decided">
        {decision.kind === 'approved' && (
          <>
            <Typography level="title-sm" sx={{ color: studioColor('success') }}>
              Approved
            </Typography>
            <Typography
              level="body-sm"
              sx={{ color: studioColor('text-secondary') }}
              data-testid="product-draft-folder"
            >
              {decision.folder ? `Saved to ${decision.folder}` : 'Approved. No files were saved to a folder.'}
            </Typography>
          </>
        )}
        {decision.kind === 'rejected' && (
          <Typography level="title-sm" sx={{ color: studioColor('text-strong') }}>
            Rejected
          </Typography>
        )}
        {decision.kind === 'redone' && (
          <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
            Redo started. This draft is rejected, and the new one will appear in the list when it is ready.
          </Typography>
        )}
      </Panel>
    );
  }

  return (
    <Panel label="Review" testId="product-draft-actions">
      <Textarea
        minRows={2}
        value={note}
        onChange={event => setNote(event.target.value)}
        placeholder="Note: what to change for a redo (required), or why you reject (optional)"
        disabled={busy}
        slotProps={{ textarea: { 'aria-label': 'Review note', maxLength: 500, 'data-testid': 'product-draft-note' } }}
      />
      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
        <Button size="sm" disabled={busy} onClick={() => void approve()} data-testid="product-draft-approve">
          Approve
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={busy || trimmed.length === 0}
          onClick={() => void redo()}
          data-testid="product-draft-redo"
        >
          Redo
        </Button>
        <Button
          size="sm"
          variant="plain"
          color="danger"
          disabled={busy}
          onClick={() => void reject()}
          data-testid="product-draft-reject"
        >
          Reject
        </Button>
      </Stack>
      {message && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }} data-testid="product-draft-action-error">
          {message}
        </Typography>
      )}
    </Panel>
  );
}

/**
 * The review view of a product story: both cuts (or the image post or carousel frames), the captions to copy, where the draft came from,
 * and Approve / Redo / Reject. The timeline is not editable here; changes go through Redo. Without
 * `marketing` (the experiment is off) it is read-only.
 */
export function ProductStoryDraft({
  detail,
  productions,
  marketing,
  onDecided,
}: {
  detail: ProductionDetail;
  productions: Pick<ProductionsApi, 'media'>;
  marketing?: MarketingApi;
  /** Called after a decision lands, so the lists can reload their review counts. */
  onDecided?: () => void;
}) {
  // 9:16 then 16:9, then any other cut in its stored order: an unexpected aspect is shown, never dropped.
  const videos = byAspect(
    detail.deliverables.filter(deliverable => !isImage(deliverable)),
    ASPECT_ORDER
  );
  const stills = detail.deliverables.filter(isImage);
  const format = detail.source?.format ?? (stills.length > 0 && videos.length === 0 ? 'image' : 'video');
  const stillDraft = format !== 'video';
  const status = detail.review?.status;

  return (
    <Stack spacing={2} data-testid="product-draft">
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ pl: 5 }}>
        {status && (
          <Chip size="sm" variant="soft" color={status === 'approved' ? 'success' : 'neutral'}>
            {DECIDED_LABEL[status]}
          </Chip>
        )}
        {detail.source && <SourceLine source={detail.source} />}
      </Stack>
      {detail.review?.note && (
        <Typography level="body-sm" sx={{ color: studioColor('text-secondary'), pl: 5 }}>
          Note: {detail.review.note}
        </Typography>
      )}
      <Panel label={stillDraft ? FORMAT_LABEL[format] : 'Cuts'} testId="product-draft-cuts">
        {videos.length === 0 && stills.length === 0 ? (
          <Typography level="body-sm" sx={{ color: studioColor('text-muted') }} data-testid="product-draft-empty">
            {stillDraft ? 'This draft has no finished images.' : 'This draft has no finished videos.'}
          </Typography>
        ) : (
          <Stack spacing={2} sx={{ minWidth: 0 }}>
            {videos.length > 0 && (
              <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems="flex-start" sx={{ minWidth: 0 }}>
                {videos.map(deliverable => (
                  <DeliverablePlayer key={deliverable.fileId} productions={productions} deliverable={deliverable} />
                ))}
              </Stack>
            )}
            {stills.length > 0 && <StillDeliverables productions={productions} stills={stills} />}
          </Stack>
        )}
      </Panel>
      {detail.socialCopy && <CaptionCopy socialCopy={detail.socialCopy} />}
      {marketing && status === 'needs_review' && (
        <ReviewActions marketing={marketing} productionId={detail.id} onDecided={onDecided} />
      )}
    </Stack>
  );
}
