/** What moving from `before` to `after` grants and revokes, both in the order of `catalogue`. */
export const diffPermissionSets = <P extends string>(
  catalogue: readonly P[],
  before: readonly P[],
  after: readonly P[]
): { granted: P[]; revoked: P[] } => ({
  granted: catalogue.filter(id => after.includes(id) && !before.includes(id)),
  revoked: catalogue.filter(id => before.includes(id) && !after.includes(id)),
});
