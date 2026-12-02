import { z } from 'zod';
import { AppIdSchema, type AppId } from './appId';
import { InstalledAppSchema, type InstalledApp, type InstalledAppState } from './installRecord';

/**
 * How a client reads install records from the server. The strict schemas reject a capability
 * kind, status or reason this client does not know, which a newer server may send. Rejecting
 * the whole list would hide every app, and guessing would risk running an app with a grant or
 * state this client cannot enforce. So each record is read on its own: one this client fully
 * understands is `supported`; anything else is `unsupported` and never runnable here, while
 * still carrying what the client can safely show (name, and the state when it is a known one,
 * so a revoked app is still removed).
 *
 * Unknown fields on a supported record are dropped, so a new restriction (a grant expiry, say)
 * must arrive as a new capability kind, state or reason, or a version bump, never as an optional
 * field on an existing shape: an older client would silently ignore it.
 */
export type InstalledAppForClient =
  | { compatibility: 'supported'; record: InstalledApp }
  | {
      compatibility: 'unsupported';
      app_id: AppId | null;
      name: string | null;
      state: InstalledAppState | 'unknown';
      /** Why the record did not parse, as `path: message` lines, for logs and diagnostics. */
      issues: string[];
    };

const KnownStateSchema = z.object({ state: z.enum(['active', 'disabled', 'revoked']) });
const LooseRecordSchema = z.object({ app_id: z.unknown(), name: z.unknown(), status: z.unknown() });

export function readInstalledAppForClient(input: unknown): InstalledAppForClient {
  const strict = InstalledAppSchema.safeParse(input);
  if (strict.success) return { compatibility: 'supported', record: strict.data };

  const loose = LooseRecordSchema.safeParse(input);
  const fields = loose.success ? loose.data : { app_id: undefined, name: undefined, status: undefined };
  const name = z.string().min(1).safeParse(fields.name);
  const state = KnownStateSchema.safeParse(fields.status);
  return {
    compatibility: 'unsupported',
    app_id: AppIdSchema.safeParse(fields.app_id).data ?? null,
    name: name.success ? name.data : null,
    state: state.success ? state.data.state : 'unknown',
    issues: strict.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
  };
}

const ListEnvelopeSchema = z.object({ data: z.array(z.unknown()), next_cursor: z.string().nullable() });

/**
 * Reads one page of `GET /api/v1/installed-apps`, record by record. Throws when the page
 * envelope itself is malformed, since then nothing in it can be trusted.
 */
export function readInstalledAppListForClient(input: unknown): {
  data: InstalledAppForClient[];
  next_cursor: string | null;
} {
  const page = ListEnvelopeSchema.parse(input);
  return { data: page.data.map(readInstalledAppForClient), next_cursor: page.next_cursor };
}

/** Whether this client may launch the app: it understands the whole record and the app is active. */
export function isInstalledAppRunnable(app: InstalledAppForClient): boolean {
  return app.compatibility === 'supported' && app.record.status.state === 'active';
}
