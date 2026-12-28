import React from 'react';
import { Box, DialogTitle, Modal, ModalClose, ModalDialog, Typography } from '@mui/joy';
import { ExploreSignInButton, ExploreSignUpButton } from './exploreVisitor';

/** Shown over Quick look when a signed-out visitor presses a reaction. */
export function ReactSignInDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose}>
      <ModalDialog
        aria-describedby="explore-react-signin-text"
        data-testid="explore-react-signin-dialog"
        // Portalled, but React still bubbles its keys to Quick look, whose arrows would change the page behind.
        onKeyDown={event => {
          if (event.key.startsWith('Arrow')) event.stopPropagation();
        }}
        sx={{ width: 'min(25rem, calc(100vw - 2.5rem))', borderRadius: '1rem', p: 3, gap: 0 }}
      >
        <ModalClose aria-label="Close" data-testid="explore-react-signin-close-btn" />
        <DialogTitle sx={{ mr: 4, mb: 0.75 }}>Sign in to react</DialogTitle>
        <Typography id="explore-react-signin-text" level="body-sm" textColor="text.secondary" sx={{ mb: 2.5 }}>
          {"Reactions help people find good pages. You'll come back to Explore after you sign in."}
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, '& > *': { flex: 1 } }}>
          <ExploreSignInButton testId="explore-react-signin-btn" variant="outlined" color="neutral" />
          <ExploreSignUpButton testId="explore-react-signup-btn" />
        </Box>
      </ModalDialog>
    </Modal>
  );
}

export default ReactSignInDialog;
