/** Management views must not display a previous owner's standing permission as the current owner's consent.
 * Keep visibility-paused grants from the same owner: returning to that visibility can resume them.
 * This is serialization only; exposureCeiling still independently authorizes every action. */
export function ownerBoundAgentUpdatePermission(page: { ownerId?: unknown; agentUpdatePermission?: unknown }): unknown {
  const grant = page.agentUpdatePermission;
  return typeof page.ownerId === 'string' &&
    grant !== null &&
    typeof grant === 'object' &&
    'grantedBy' in grant &&
    grant.grantedBy === page.ownerId
    ? grant
    : null;
}
