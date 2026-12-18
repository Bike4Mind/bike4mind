import React, { createContext, useContext } from 'react';

/**
 * Whether the page hosting a chat renders the side-panel artifact viewer that chat content opens
 * through setSessionLayout: ArtifactPreviewCard, CodeArtifactPreviewCard, and the chess and
 * Mermaid blocks in PromptReplies. Notebooks do; the admin assistant panel (AdminPage) does not,
 * so it sets this false and those stop offering to open the viewer. Defaults to true.
 */
const ArtifactViewerAvailableContext = createContext(true);

export const ArtifactViewerAvailableProvider: React.FC<{ available: boolean; children: React.ReactNode }> = ({
  available,
  children,
}) => <ArtifactViewerAvailableContext.Provider value={available}>{children}</ArtifactViewerAvailableContext.Provider>;

export const useArtifactViewerAvailable = (): boolean => useContext(ArtifactViewerAvailableContext);
