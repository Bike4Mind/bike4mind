import React from 'react';
import { Box, Modal, ModalClose, ModalDialog, Typography } from '@mui/joy';
import type { OrgArtifactDocument } from '@bike4mind/common';
import { OrgArtifactFrame } from './OrgArtifactFrame';

export type OrgArtifactPreviewModalProps = {
  title: string;
  /** Null while closed. */
  document: OrgArtifactDocument | null;
  onClose: () => void;
};

/** A copy as the organization will see it, before it is shared or updated. */
export function OrgArtifactPreviewModal({ title, document, onClose }: OrgArtifactPreviewModalProps) {
  return (
    <Modal open={document !== null} onClose={onClose}>
      <ModalDialog
        size="sm"
        sx={{ width: 'min(75rem, 95vw)', height: '90vh', p: 0, gap: 0, overflow: 'hidden' }}
        aria-label={`Preview of ${title}`}
        data-testid="org-artifact-preview-dialog"
      >
        <Box sx={{ px: 2, py: 1.25, pr: 6, borderBottom: '1px solid', borderColor: 'divider' }}>
          <Typography level="title-sm" noWrap>
            {title}
          </Typography>
          <ModalClose />
        </Box>
        {document && <OrgArtifactFrame title={title} document={document} />}
      </ModalDialog>
    </Modal>
  );
}
