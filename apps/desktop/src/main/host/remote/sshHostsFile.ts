import { copyFile, readFile } from 'node:fs/promises';
import { z } from 'zod';
import { manualSshTargetSchema, type SshHostRoute } from '@shared/sshTarget';
import { PreferenceFile } from '../../preferenceFile';
import { isValidSshAlias } from './sshCommand';

export const SSH_HOSTS_FILE_NAME = 'hosts.json';

/**
 * A route as stored: an alias of `~/.ssh/config`, or a target the user typed. Only the host, the
 * user and the port are kept for a typed one; keys and passwords stay with ssh.
 */
export const sshRouteSchema: z.ZodType<SshHostRoute> = z.discriminatedUnion('source', [
  z.object({ source: z.literal('sshConfigAlias'), alias: z.string().refine(isValidSshAlias) }).strict(),
  z.object({ source: z.literal('manual'), target: manualSshTargetSchema }).strict(),
]);

/**
 * One remote machine Desktop connects to over SSH. `id` is Desktop's key for it (the `hostId` of
 * the ConnectionManager, the host bridge and HostEntry) and never changes. `reportedHostId` is the
 * id the host program itself reports in `host/initialize`, known after the first connection: two
 * aliases that reach the same reportedHostId are one host with two routes.
 */
export const sshHostRecordSchema = z.object({
  id: z.string().min(1),
  reportedHostId: z.string().min(1).nullable(),
  /** The ways to reach this host, tried in order; the first names it in the host list. */
  routes: z.array(sshRouteSchema),
  /** False after the user disconnects the host, until they connect it again. */
  enabled: z.boolean(),
  /** When a connection last reached the host, in ms since the epoch. */
  lastSeenAt: z.number().nullable(),
  /** The user agreed to install and update the host program on this machine. */
  installConsent: z.boolean(),
});
export type SshHostRecord = z.infer<typeof sshHostRecordSchema>;

/**
 * `hosts.json` stays at version 1 and readable by builds that only know aliases: their reader
 * ignores unknown keys. Hosts with an alias route keep it in `aliases` exactly as before, plus
 * `routes` (every route, in order) only when a typed route is among them. Hosts reached only by
 * typed routes go in `manualHosts`, which such a build does not read, so it sees its alias hosts
 * and simply not the typed ones (and drops the extras on its next save). `order` keeps the host
 * list's order across the two lists.
 */
export const SSH_HOSTS_FILE_VERSION = 1;
export type SshHostsFileContents = { version: typeof SSH_HOSTS_FILE_VERSION; hosts: SshHostRecord[] };

type StoredRecordBase = Omit<SshHostRecord, 'routes'>;
type StoredAliasHost = StoredRecordBase & { aliases: string[]; routes?: SshHostRoute[] };
type StoredManualHost = StoredRecordBase & { routes: SshHostRoute[] };
export type StoredSshHostsFile = {
  version: typeof SSH_HOSTS_FILE_VERSION;
  hosts: StoredAliasHost[];
  manualHosts?: StoredManualHost[];
  order?: string[];
};

const fileShape = z.object({
  version: z.literal(SSH_HOSTS_FILE_VERSION),
  hosts: z.array(z.unknown()),
  manualHosts: z.array(z.unknown()).optional(),
  order: z.array(z.string()).optional(),
});

const recordBase = sshHostRecordSchema.omit({ routes: true });
const aliasHostShape = recordBase.extend({ aliases: z.array(z.unknown()), routes: z.unknown().optional() });

const aliasesOf = (routes: SshHostRoute[]): string[] =>
  routes.flatMap(route => (route.source === 'sshConfigAlias' ? [route.alias] : []));

/**
 * A record of `hosts`: its `routes` count only while their aliases are still exactly `aliases`
 * (an alias-only build may have edited the list since); otherwise the aliases alone are its routes.
 */
function decodeAliasHost(raw: unknown): SshHostRecord | null {
  const shape = aliasHostShape.safeParse(raw);
  if (!shape.success) return null;
  const { aliases, routes: storedRoutes, ...base } = shape.data;
  const routes = z.array(sshRouteSchema).safeParse(storedRoutes);
  const fromAliases = aliases.map(alias => ({ source: 'sshConfigAlias', alias }));
  const consistent =
    routes.success && JSON.stringify(aliasesOf(routes.data)) === JSON.stringify(aliases) && aliases.length > 0;
  const record = sshHostRecordSchema.safeParse({ ...base, routes: consistent ? routes.data : fromAliases });
  return record.success && record.data.routes.length > 0 ? record.data : null;
}

function decodeManualHost(raw: unknown): SshHostRecord | null {
  const record = sshHostRecordSchema.safeParse(raw);
  if (!record.success || record.data.routes.length === 0) return null;
  return record.data.routes.every(route => route.source === 'manual') ? record.data : null;
}

/**
 * Accepts anything, as a PreferenceFile parse must: a missing or unreadable file is an empty list,
 * and a record that does not parse (a hand edit, an alias that is no longer valid) is dropped on
 * its own instead of costing the rest.
 */
export function parseSshHostsFile(value: unknown): SshHostsFileContents {
  const parsed = fileShape.safeParse(value);
  if (!parsed.success) return { version: SSH_HOSTS_FILE_VERSION, hosts: [] };
  const ids = new Set<string>();
  const hosts: SshHostRecord[] = [];
  const decoded = [...parsed.data.hosts.map(decodeAliasHost), ...(parsed.data.manualHosts ?? []).map(decodeManualHost)];
  for (const record of decoded) {
    if (!record || ids.has(record.id)) continue;
    ids.add(record.id);
    hosts.push(record);
  }
  const order = parsed.data.order ?? [];
  const position = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  hosts.sort((a, b) => position(a.id) - position(b.id));
  return { version: SSH_HOSTS_FILE_VERSION, hosts };
}

/** The file form of `contents`; a list of alias hosts alone is written exactly as before typed hosts. */
export function encodeSshHostsFile(contents: SshHostsFileContents): StoredSshHostsFile {
  const hosts: StoredAliasHost[] = [];
  const manualHosts: StoredManualHost[] = [];
  for (const { routes, ...base } of contents.hosts) {
    const aliases = aliasesOf(routes);
    if (aliases.length === 0) manualHosts.push({ ...base, routes });
    else if (aliases.length === routes.length) hosts.push({ ...base, aliases });
    else hosts.push({ ...base, aliases, routes });
  }
  if (manualHosts.length === 0) return { version: SSH_HOSTS_FILE_VERSION, hosts };
  return { version: SSH_HOSTS_FILE_VERSION, hosts, manualHosts, order: contents.hosts.map(record => record.id) };
}

/** Suffix of the copy kept of a `hosts.json` this build cannot read, before anything overwrites it. */
export const UNREADABLE_COPY_SUFFIX = '.unreadable';

/**
 * Keeps a copy of a file that exists but does not parse (a hand edit gone wrong, or a newer
 * build's version), because the first save after loading it as empty would replace it.
 */
async function preserveUnreadable(path: string, log: (message: string) => void): Promise<void> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  if (fileShape.safeParse(raw).success) return;
  await copyFile(path, `${path}${UNREADABLE_COPY_SUFFIX}`);
  log(
    `HOST: ${path} could not be read; kept a copy at ${path}${UNREADABLE_COPY_SUFFIX} and started an empty host list`
  );
}

export type SshHostStore = {
  load(): Promise<SshHostsFileContents>;
  update(patch: Partial<SshHostsFileContents>): Promise<SshHostsFileContents>;
};

/** `hosts.json` in userData: the remote hosts Desktop knows, written atomically and owner-only. */
export function sshHostsFile(path: string, log: (message: string) => void): SshHostStore {
  const file = new PreferenceFile(path, value => encodeSshHostsFile(parseSshHostsFile(value)), 'SSH hosts');
  return {
    load: async () => {
      await preserveUnreadable(path, log);
      return parseSshHostsFile(await file.load());
    },
    update: async patch => {
      const next = { ...parseSshHostsFile(file.current()), ...patch };
      // The whole file: merging would keep `manualHosts` and `order` once the last typed host is removed.
      return parseSshHostsFile(await file.replace(encodeSshHostsFile(next)));
    },
  };
}
