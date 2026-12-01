import { randomBytes } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { restrictMode } from './privateDirectory';
import { KEY_ID_PATTERN, WRAPPING_KEY_BACKENDS } from './wrappingKeyStore';

export const SECRET_KEY_REFERENCE_FILE = 'secret-key.json';
const OWNER_ONLY_FILE = 0o600;

const referenceSchema = z.strictObject({
  version: z.literal(1),
  backend: z.enum(WRAPPING_KEY_BACKENDS),
  keyId: z.string().regex(KEY_ID_PATTERN),
  createdAt: z.string(),
});

/**
 * The durable record that this data directory's secrets are sealed under an OS-held key. Its
 * presence is what forbids falling back to 0600 files: once it exists, a missing key or store is
 * reported, never silently replaced.
 */
export type SecretKeyReference = z.infer<typeof referenceSchema>;

export class UnreadableKeyReferenceError extends Error {
  override readonly name = 'UnreadableKeyReferenceError';
}

export function secretKeyReferencePath(dataDirectory: string): string {
  return join(dataDirectory, SECRET_KEY_REFERENCE_FILE);
}

/** Null when there is none; throws {@link UnreadableKeyReferenceError} for one that cannot be trusted. */
export async function readSecretKeyReference(dataDirectory: string): Promise<SecretKeyReference | null> {
  let text: string;
  try {
    text = await readFile(secretKeyReferencePath(dataDirectory), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new UnreadableKeyReferenceError(
      `The secret key reference could not be read (${(err as NodeJS.ErrnoException).code ?? 'unknown'}).`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UnreadableKeyReferenceError('The secret key reference is not valid JSON.');
  }
  const result = referenceSchema.safeParse(parsed);
  if (!result.success) throw new UnreadableKeyReferenceError('The secret key reference has an unexpected shape.');
  await restrictMode(secretKeyReferencePath(dataDirectory), OWNER_ONLY_FILE);
  return result.data;
}

/**
 * Writes the reference atomically and durably: a 0600 temporary file, fsync, rename over the
 * target, then fsync of the directory. Only after this resolves may anything be sealed under the key.
 */
export async function writeSecretKeyReference(dataDirectory: string, reference: SecretKeyReference): Promise<void> {
  const target = secretKeyReferencePath(dataDirectory);
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const file = await open(temporary, 'wx', OWNER_ONLY_FILE);
  try {
    await file.writeFile(`${JSON.stringify(referenceSchema.parse(reference), null, 2)}\n`, 'utf8');
    await file.sync();
  } catch (err) {
    await file.close();
    await unlink(temporary).catch(() => undefined);
    throw err;
  }
  await file.close();
  try {
    await rename(temporary, target);
  } catch (err) {
    await unlink(temporary).catch(() => undefined);
    throw err;
  }
  await syncDirectory(dataDirectory);
}

/** Forgets the recorded key, so the next open finds or creates one again. A missing file is fine. */
export async function removeSecretKeyReference(dataDirectory: string): Promise<void> {
  try {
    await unlink(secretKeyReferencePath(dataDirectory));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await syncDirectory(dataDirectory);
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
