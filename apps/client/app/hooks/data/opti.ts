import { OPTI_SURFACE } from '@bike4mind/common';
import { useWorkspaceAccess, useWorkspaceVisible } from './workspaceAccess';

/** Access to the `opti` workspace, for the API-key scope gate (see `useWorkspaceAccess`). */
export function useOptiAccess(): boolean {
  return useWorkspaceAccess(OPTI_SURFACE);
}

/** Whether the `opti` workspace's launch points show (see `useWorkspaceVisible`). */
export function useOptiVisible(): boolean {
  return useWorkspaceVisible(OPTI_SURFACE);
}
