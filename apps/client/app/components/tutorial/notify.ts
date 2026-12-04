import type { ReactNode } from 'react';
import { toast } from 'sonner';

// Bottom-left keeps a notice off the composer's Send button. The info variant renders with a fixed light palette
// in both modes because the app's Toaster has no theme prop.
export const notify = (
  notice: string,
  opts?: { testId?: string; action?: { label: ReactNode; onClick: () => void } }
) => toast.info(notice, { position: 'bottom-left', ...opts });
