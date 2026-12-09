import React, { createContext, useContext } from 'react';

/**
 * Hides every message, image and artifact action that carries the conversation out of the chat:
 * publish/share, fork, quickstart, send to a data lake, and save as a file to the library. Copying
 * and local downloads stay. Narrower than SessionReadOnlyContext, which also removes the composer.
 * SessionContainer's `disableExportActions` prop provides it (the admin assistant panel, whose
 * temporary session the server also refuses to share, publish, export or copy). Defaults to false.
 */
const SessionExportActionsDisabledContext = createContext(false);

export const SessionExportActionsDisabledProvider: React.FC<{ disabled: boolean; children: React.ReactNode }> = ({
  disabled,
  children,
}) => (
  <SessionExportActionsDisabledContext.Provider value={disabled}>
    {children}
  </SessionExportActionsDisabledContext.Provider>
);

export const useSessionExportActionsDisabled = (): boolean => useContext(SessionExportActionsDisabledContext);
