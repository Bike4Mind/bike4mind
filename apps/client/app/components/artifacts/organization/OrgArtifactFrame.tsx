import React, { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Box, Modal, ModalClose, ModalDialog } from '@mui/joy';
import type { OrgArtifactDocument } from '@bike4mind/common';
import { openInNewTab } from '@client/app/utils/externalLinks';

const FRAME_SRC = '/api/org-artifact-sandbox';
const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

const frameMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('b4m-org-artifact-ready') }),
  z.object({
    type: z.literal('b4m-org-artifact-click'),
    target: z.enum(['link', 'image']),
    index: z.number().int().min(0),
  }),
]);

type EnlargedImage = { src: string; alt: string };

function openLink(address: string | undefined): void {
  if (!address || !URL.canParse(address) || !LINK_PROTOCOLS.has(new URL(address).protocol)) return;
  openInNewTab(address);
}

/** The frame only names an image by number; the picture comes from our own copy of the document. */
function findImage(html: string, index: number): EnlargedImage | null {
  const image = new DOMParser().parseFromString(html, 'text/html').querySelector(`img[data-b4m-image="${index}"]`);
  const src = image?.getAttribute('src');
  if (!src?.startsWith('data:image/')) return null;
  return { src, alt: image?.getAttribute('alt') || 'Enlarged image' };
}

export type OrgArtifactFrameProps = { title: string; document: OrgArtifactDocument };

/**
 * An organization's copy in its locked frame (/api/org-artifact-sandbox, which documents the messages).
 * The frame can only say which numbered link or image was clicked; opening it happens here.
 */
export function OrgArtifactFrame({ title, document: content }: OrgArtifactFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  // Counts instead of a flag: a reloaded frame asks for the page again.
  const [readyCount, setReadyCount] = useState(0);
  const [enlarged, setEnlarged] = useState<EnlargedImage | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      // The frame's origin is opaque, so its window is what identifies it.
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const message = frameMessageSchema.safeParse(event.data);
      if (!message.success) return;
      if (message.data.type === 'b4m-org-artifact-ready') setReadyCount(count => count + 1);
      else if (message.data.target === 'link') openLink(content.links[message.data.index]);
      else setEnlarged(findImage(content.html, message.data.index));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [content]);

  useEffect(() => {
    // An opaque origin cannot be named as the target. The frame has no network access to pass this on.
    if (readyCount > 0) {
      frameRef.current?.contentWindow?.postMessage({ type: 'b4m-org-artifact-document', html: content.html }, '*');
    }
  }, [readyCount, content.html]);

  const closeImage = () => setEnlarged(null);
  return (
    <>
      <Box
        component="iframe"
        ref={frameRef}
        src={FRAME_SRC}
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        data-testid="org-artifact-frame"
        // Pages are written for a white background, whatever the app's theme.
        sx={{ flex: 1, width: '100%', height: '100%', minHeight: 0, border: 0, bgcolor: '#fff', colorScheme: 'light' }}
      />
      <Modal open={enlarged !== null} onClose={closeImage}>
        <ModalDialog
          aria-label={enlarged?.alt}
          onClick={closeImage}
          data-testid="org-artifact-image-dialog"
          sx={{ p: 0, border: 0, bgcolor: 'transparent', boxShadow: 'none', maxWidth: '95vw', maxHeight: '95vh' }}
        >
          <Box
            component="img"
            src={enlarged?.src}
            alt={enlarged?.alt}
            sx={{ display: 'block', maxWidth: '95vw', maxHeight: '95vh', objectFit: 'contain', cursor: 'zoom-out' }}
          />
          <ModalClose variant="solid" color="neutral" data-testid="org-artifact-image-close-btn" />
        </ModalDialog>
      </Modal>
    </>
  );
}
