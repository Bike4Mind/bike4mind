import { User } from './UserModel';

const QUERY_TIMEOUT_MS = 2000;

/**
 * Usernames of the OTHER accounts created in [since, until] whose name starts with `prefix` (letters
 * only, any case), suspended and soft-deleted ones included. Null when more than `maxRows` match: a
 * truncated list would read as a low count.
 */
export async function findSignupUsernames(input: {
  prefix: string;
  excludeUserId: string;
  since: Date;
  until: Date;
  maxRows: number;
}): Promise<string[] | null> {
  if (!/^\p{L}+$/u.test(input.prefix)) throw new Error('Username prefix must be letters only');
  const rows = await User.find(
    {
      createdAt: { $gte: input.since, $lte: input.until },
      username: { $regex: `^\\s*${input.prefix}`, $options: 'i' },
      _id: { $ne: input.excludeUserId },
    },
    { username: 1, _id: 0 }
  )
    // An explicit null session keeps this read out of a caller's transaction, which a timeout would abort.
    .session(null)
    .maxTimeMS(QUERY_TIMEOUT_MS)
    .limit(input.maxRows + 1)
    .lean();
  if (rows.length > input.maxRows) return null;
  return rows.flatMap(row => (typeof row.username === 'string' ? [row.username] : []));
}
