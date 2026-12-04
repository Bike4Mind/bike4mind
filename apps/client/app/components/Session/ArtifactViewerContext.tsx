import React, { createContext, useContext } from 'react';

/**
 * Whether the page hosting a chat renders the side-panel artifact viewer that
 * ArtifactPreviewCard and CodeArtifactPreviewCard open through setSessionLayout. Notebooks do;
 * the admin assistant panel (AdminPage) does not, so it sets this false and the cards drop their
 * "Open in full viewer" button and card click. Defaults to true.
 */
const ArtifactViewerAvailableContext = createContext(true);

export const ArtifactViewerAvailableProvider: React.FC<{ available: boolean; children: React.ReactNode }> = ({
  available,
  children,
}) => <ArtifactViewerAvailableContext.Provider value={available}>{children}</ArtifactViewerAvailableContext.Provider>;

export const useArtifactViewerAvailable = (): boolean => useContext(ArtifactViewerAvailableContext);
