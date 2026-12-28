import type React from 'react';

/** Reports a click that follows the link itself: any click nothing else took, or a middle click. */
export function followedLinkHandlers(onFollowed: () => void) {
  return {
    onClick: (event: React.MouseEvent<HTMLElement>) => {
      // Alt-click downloads the link instead of opening it.
      if (!event.defaultPrevented && !event.altKey) onFollowed();
    },
    onAuxClick: (event: React.MouseEvent<HTMLElement>) => {
      if (event.button === 1) onFollowed();
    },
  };
}
