import type { ReactNode } from 'react';
import { type ExternalToast, toast } from 'sonner';

// Bottom-left keeps a notice off the composer's Send button; a caller passes `position` only for a notice raised
// while the coach card docks (LANDED_EARLIER_TOAST in TutorialRunner.tsx). The info variant renders with a fixed
// light palette in both modes because the app's Toaster has no theme prop.
export const notify = (
  notice: string,
  opts?: {
    testId?: string;
    action?: { label: ReactNode; onClick: () => void };
    position?: ExternalToast['position'];
  }
) => toast.info(notice, { position: 'bottom-left', ...opts });
