import { z } from 'zod';

/**
 * A machine the user typed in Settings > Connections: `host`, `user@host`, `user@host:port`, or
 * the same as an `ssh://` URL. It is untrusted input that ends up on an ssh command line, so it is
 * parsed into this strict shape before anything else sees it, and main parses it again on arrival
 * (the renderer's parse is only for fast feedback).
 *
 * `host` is a DNS name or IPv4 address, lower case, or an IPv6 address without its brackets;
 * `user` and `port` are null when the user left them to their SSH config.
 */
export type ManualSshTarget = { host: string; user: string | null; port: number | null };

const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const MAX_USER_LENGTH = 32;
const MAX_PORT = 65_535;

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const NUMERIC_LABEL = /^[0-9]+$/;
/** Conservative on purpose: what useradd accepts by default, which keeps it inert in a URL and on a command line. */
const USER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const PORT_PATTERN = /^[1-9][0-9]{0,4}$/;
const HEX_GROUP = /^[0-9a-f]{1,4}$/;

/**
 * Characters a shell or ssh would read as syntax rather than as part of a name. None can appear in
 * a valid target, so naming them in the message is more useful than a generic "invalid".
 */
const SHELL_CHARACTERS = /[;&|$`<>(){}\\'"*?!#~%^,=+]/;
// eslint-disable-next-line no-control-regex -- matching control characters is the point.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export function isDnsName(host: string): boolean {
  if (host.length === 0 || host.length > MAX_HOST_LENGTH) return false;
  const labels = host.split('.');
  if (!labels.every(label => label.length <= MAX_LABEL_LENGTH && DNS_LABEL.test(label))) return false;
  // All-numeric dotted names are read as IPv4 by resolvers, so they must be a valid one.
  return !labels.every(label => NUMERIC_LABEL.test(label)) || isIpv4(host);
}

export function isIpv4(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

/** An IPv6 address in any of its textual forms (RFC 4291 section 2.2), without a zone id. */
export function isIpv6(address: string): boolean {
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  if (lastColon === -1) return false;
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    // A trailing dotted IPv4 (`::ffff:192.0.2.1`) fills the last two groups.
    if (!isIpv4(tail)) return false;
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return false;
  const groups = halves.map(half => (half === '' ? [] : half.split(':')));
  if (!groups.every(list => list.every(group => HEX_GROUP.test(group)))) return false;
  const count = groups.reduce((total, list) => total + list.length, 0);
  return halves.length === 2 ? count < 8 : count === 8;
}

export const isValidSshUser = (user: string): boolean => user.length <= MAX_USER_LENGTH && USER_PATTERN.test(user);

/**
 * The one spelling of an IPv6 address (lower case, zeros compressed, as the URL standard writes
 * it), so `2001:DB8:0::1` and `2001:db8::1` are one target and round-trip as one destination.
 */
export function canonicalIpv6(address: string): string | null {
  if (!isIpv6(address)) return null;
  return new URL(`http://[${address}]`).hostname.slice(1, -1);
}

/** A host as the parser leaves it: a lower-case DNS name or IPv4 address, or a canonical IPv6 address. */
const isValidHost = (host: string): boolean =>
  host.includes(':') ? canonicalIpv6(host) === host : isDnsName(host) && host === host.toLowerCase();

/** The stored and IPC shape: every field checked again, never trusted because a renderer built it. */
export const manualSshTargetSchema = z
  .object({
    host: z.string().refine(isValidHost, 'Not a host name or IP address'),
    user: z.string().refine(isValidSshUser, 'Not a user name ssh accepts').nullable(),
    port: z.number().int().min(1).max(MAX_PORT).nullable(),
  })
  .strict();

/** Why a typed target was refused; each has its own sentence (SSH_TARGET_ERROR_MESSAGES). */
export type SshTargetInputError =
  | 'empty'
  | 'tooLong'
  | 'controlCharacter'
  | 'whitespace'
  | 'leadingDash'
  | 'shellCharacter'
  | 'unsupportedScheme'
  | 'path'
  | 'multipleAt'
  | 'invalidUser'
  | 'unbracketedIpv6'
  | 'invalidIpv6'
  | 'invalidPort'
  | 'invalidHost';

export const SSH_TARGET_ERROR_MESSAGES: Record<SshTargetInputError, string> = {
  empty: 'Type a host name, like example-host or user@example-host.',
  tooLong: 'That is too long to be a host name.',
  controlCharacter: 'Remove the invisible control characters.',
  whitespace: 'Remove the spaces. A host name has none.',
  leadingDash: 'A host name cannot start with "-".',
  shellCharacter: 'Remove the special characters. Use letters, digits, dots and dashes, like user@example-host:2222.',
  unsupportedScheme: 'Only ssh:// addresses work here. Leave the prefix out, or use ssh://.',
  path: 'Leave out the path after the host name.',
  multipleAt: 'Use one "@", between the user name and the host.',
  invalidUser: 'The user name can only have letters, digits, ".", "_" and "-", and starts with a letter or digit.',
  unbracketedIpv6: 'Put an IPv6 address in brackets, like [2001:db8::1].',
  invalidIpv6: 'That is not a valid IPv6 address.',
  invalidPort: 'The port must be a number from 1 to 65535.',
  invalidHost: 'That is not a valid host name or IP address.',
};

export type SshTargetParse = { ok: true; target: ManualSshTarget } | { ok: false; error: SshTargetInputError };

const fail = (error: SshTargetInputError): SshTargetParse => ({ ok: false, error });
/**
 * Generous enough for the longest valid `ssh://user@host:port/`, short enough to never be a paste
 * of something else.
 */
const MAX_INPUT_LENGTH = 6 + MAX_USER_LENGTH + 1 + MAX_HOST_LENGTH + 2 + 6 + 1;

/** Splits `host`, `host:port`, `[v6]` or `[v6]:port`; the host is checked by the caller. */
function splitHostPort(text: string): { host: string; port: string | null; bracketed: boolean } | SshTargetInputError {
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close === -1) return 'invalidIpv6';
    const rest = text.slice(close + 1);
    if (rest !== '' && !rest.startsWith(':')) return 'invalidIpv6';
    return { host: text.slice(1, close), port: rest === '' ? null : rest.slice(1), bracketed: true };
  }
  const colons = text.split(':').length - 1;
  if (colons > 1) return 'unbracketedIpv6';
  if (colons === 1) {
    const [host, port] = text.split(':');
    return { host, port, bracketed: false };
  }
  return { host: text, port: null, bracketed: false };
}

/**
 * Parses what the user typed. Surrounding whitespace is ignored (a paste often carries it);
 * everything else that is not part of a strict target is refused with the reason, so the inline
 * message can say exactly what to change.
 */
export function parseSshTargetInput(input: string): SshTargetParse {
  let text = input.trim();
  if (text === '') return fail('empty');
  if (text.length > MAX_INPUT_LENGTH) return fail('tooLong');
  if (/\s/.test(text)) return fail('whitespace');
  if (CONTROL_CHARACTERS.test(text)) return fail('controlCharacter');
  if (text.startsWith('-')) return fail('leadingDash');

  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  if (scheme) {
    if (scheme[1].toLowerCase() !== 'ssh') return fail('unsupportedScheme');
    text = text.slice(scheme[0].length);
    if (text.endsWith('/')) text = text.slice(0, -1);
    if (text.startsWith('-')) return fail('leadingDash');
  }
  if (text.includes('/')) return fail('path');
  if (SHELL_CHARACTERS.test(text)) return fail('shellCharacter');
  if (text === '') return fail('empty');

  const at = text.split('@');
  if (at.length > 2) return fail('multipleAt');
  const user = at.length === 2 ? at[0] : null;
  if (user !== null && !isValidSshUser(user)) return fail(user.startsWith('-') ? 'leadingDash' : 'invalidUser');

  const hostPort = splitHostPort(at[at.length - 1]);
  if (typeof hostPort === 'string') return fail(hostPort);
  if (hostPort.host.startsWith('-')) return fail('leadingDash');
  let port: number | null = null;
  if (hostPort.port !== null) {
    if (!PORT_PATTERN.test(hostPort.port) || Number(hostPort.port) > MAX_PORT) return fail('invalidPort');
    port = Number(hostPort.port);
  }
  if (hostPort.bracketed) {
    const host = canonicalIpv6(hostPort.host);
    if (host === null) return fail('invalidIpv6');
    return { ok: true, target: { host, user, port } };
  }
  const host = hostPort.host.toLowerCase();
  if (!isDnsName(host)) return fail('invalidHost');
  return { ok: true, target: { host, user, port } };
}

const bracketed = (host: string): string => (host.includes(':') ? `[${host}]` : host);

/** How the target reads to a person, and what typing it again parses back to: `user@host:port`, IPv6 in brackets. */
export function formatSshTarget(target: ManualSshTarget): string {
  const user = target.user === null ? '' : `${target.user}@`;
  const port = target.port === null ? '' : `:${target.port}`;
  return `${user}${bracketed(target.host)}${port}`;
}

/**
 * The single ssh destination argument for the target: `user@host`, or an `ssh://` URL (OpenSSH
 * 7.7 and later read one) when it has a port or is an IPv6 address, so a target is always exactly
 * one argv entry that goes after `--`, and parses back to itself (isValidSshDestination).
 */
export function sshTargetDestination(target: ManualSshTarget): string {
  const user = target.user === null ? '' : `${target.user}@`;
  const ipv6 = target.host.includes(':');
  if (target.port === null && !ipv6) return `${user}${target.host}`;
  return `ssh://${user}${bracketed(target.host)}${target.port === null ? '' : `:${target.port}`}`;
}

/** What a person types in a terminal to reach the target the same way: `ssh -p 2222 user@host`. */
export function sshTargetCommand(target: ManualSshTarget): string {
  const user = target.user === null ? '' : `${target.user}@`;
  const port = target.port === null ? '' : `-p ${target.port} `;
  return `ssh ${port}${user}${target.host}`;
}

/** Whether two targets name the same thing as typed (host case already folded by the parser). */
export const sameSshTarget = (a: ManualSshTarget, b: ManualSshTarget): boolean =>
  a.host === b.host && a.user === b.user && a.port === b.port;

/**
 * One way to reach a remote host: an alias of `~/.ssh/config`, or a target the user typed. Both
 * connect through the system ssh with the same options, so the user's config, agent, ProxyJump
 * and name resolution apply to either; a host record holds one or more of them, tried in order.
 */
export type SshHostRoute = { source: 'sshConfigAlias'; alias: string } | { source: 'manual'; target: ManualSshTarget };

/** The ssh destination argument for the route; always one argv entry, passed after `--`. */
export const sshRouteDestination = (route: SshHostRoute): string =>
  route.source === 'sshConfigAlias' ? route.alias : sshTargetDestination(route.target);

/** The route's name in the host list. */
export const sshRouteLabel = (route: SshHostRoute): string =>
  route.source === 'sshConfigAlias' ? route.alias : formatSshTarget(route.target);

/** What a user can paste into a terminal to reach the machine the same way, and see the same failure. */
export const sshRouteCommand = (route: SshHostRoute): string =>
  route.source === 'sshConfigAlias' ? `ssh ${route.alias}` : sshTargetCommand(route.target);

export const sameSshRoute = (a: SshHostRoute, b: SshHostRoute): boolean =>
  a.source === 'sshConfigAlias'
    ? b.source === 'sshConfigAlias' && a.alias === b.alias
    : b.source === 'manual' && sameSshTarget(a.target, b.target);
