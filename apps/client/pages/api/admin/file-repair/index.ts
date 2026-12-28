import { FILE_REPAIR_READ } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { summarizeFileRepair } from '@server/admin/files/fileRepair';

/**
 * GET /api/admin/file-repair: files that could not be made searchable, as counts by cause and age.
 * Never returns a file id, name, owner or raw error text.
 */
const handler = adminApi({ auth: 'jwtOnly', adminPermissions: { GET: FILE_REPAIR_READ } }).get(async (_req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(await summarizeFileRepair());
});

export const config = { api: { externalResolver: true } };
export default handler;
