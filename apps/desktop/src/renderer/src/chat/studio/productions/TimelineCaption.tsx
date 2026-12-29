import type { StudioCaptionClip } from '@bike4mind/common';

const CAPTION_INSET_PCT = 6;
const CAPTION_JUSTIFY = { top: 'flex-start', center: 'center', bottom: 'flex-end' } as const;
const CAPTION_ALIGN_ITEMS = { left: 'flex-start', center: 'center', right: 'flex-end' } as const;

/**
 * One caption over a parent with `container-type: size`. Styled inline only: the local export (localExport/) turns
 * this same markup into a picture, where the app's stylesheets do not apply.
 */
export const TimelineCaption = ({ clip }: { clip: StudioCaptionClip }) => {
  const { style } = clip;
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: CAPTION_JUSTIFY[style.position],
        alignItems: CAPTION_ALIGN_ITEMS[style.align],
        // Vertical inset only: the spec wraps at `maxWidthPct` of the full output width, so no side padding.
        padding: `${CAPTION_INSET_PCT}cqh 0`,
        pointerEvents: 'none',
      }}
    >
      <span
        data-testid={`production-preview-caption-${clip.id}`}
        style={{
          boxSizing: 'border-box',
          maxWidth: `${style.maxWidthPct}cqw`,
          fontSize: `${style.fontSizePct}cqh`,
          fontFamily: style.fontFamily,
          color: style.color,
          background: style.backgroundColor,
          padding: style.backgroundColor ? '0.15em 0.4em' : undefined,
          textAlign: style.align,
          lineHeight: 1.25,
          fontWeight: 700,
          whiteSpace: 'pre-wrap',
          textShadow: style.backgroundColor ? undefined : '0 0.05em 0.2em rgba(0, 0, 0, 0.6)',
        }}
      >
        {clip.text}
      </span>
    </div>
  );
};
