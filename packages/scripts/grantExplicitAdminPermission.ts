#!/usr/bin/env tsx

/**
 * Grants a holder-granted admin permission (HOLDER_GRANTED_ADMIN_PERMISSIONS, b4m-core/common adminPermissions.ts)
 * straight in the database. Super Admins already hold these, so it is only needed for a delegated (non-Super-Admin)
 * admin, and only a holder can grant one in the admin console. It writes no admin audit entry: prefer the console.
 *
 *   pnpm db:grant-explicit-admin-permission <email> <permission>
 */

import { HOLDER_GRANTED_ADMIN_PERMISSIONS, isHolderGrantedAdminPermission } from '@bike4mind/common';
import { User, connectDB } from '@bike4mind/database';
import { Resource } from 'sst';

async function main(): Promise<number> {
  const [email, permission] = process.argv.slice(2);
  if (!email || !permission || !isHolderGrantedAdminPermission(permission)) {
    console.error(
      `Usage: pnpm db:grant-explicit-admin-permission <email> <${HOLDER_GRANTED_ADMIN_PERMISSIONS.join(' | ')}>`
    );
    return 1;
  }

  await connectDB(Resource.MONGODB_URI.value.replace('%STAGE%', Resource.App.stage));
  const user = await User.findOneAndUpdate(
    { email },
    { $addToSet: { adminPermissions: permission } },
    { returnDocument: 'after', runValidators: true, projection: { email: 1, isAdmin: 1, adminPermissions: 1 } }
  )
    .collation({ locale: 'en', strength: 2 })
    .lean();
  if (!user) {
    console.error(`No user with email ${email}`);
    return 1;
  }
  console.log(
    `Granted ${permission} to ${user.email}. Direct permissions: ${(user.adminPermissions ?? []).join(', ')}`
  );
  if (!user.isAdmin && permission === 'credits:approve_self_grant') {
    console.log('They also need support:read to open the Approvals tab.');
  }
  return 0;
}

main()
  .then(exitCode => process.exit(exitCode))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
