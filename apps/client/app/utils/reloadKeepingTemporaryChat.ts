let keepOnNextPageHide = false;

/**
 * Reloads without closing the open temporary chat; for reloads the app itself asks for (a new version,
 * a consent change). Read by useCloseTemporaryChat's pagehide handler.
 */
export function reloadKeepingTemporaryChat(): void {
  keepOnNextPageHide = true;
  window.location.reload();
}

/** True once after reloadKeepingTemporaryChat, so only that reload keeps the chat. */
export function consumeKeepOnNextPageHide(): boolean {
  const keep = keepOnNextPageHide;
  keepOnNextPageHide = false;
  return keep;
}
