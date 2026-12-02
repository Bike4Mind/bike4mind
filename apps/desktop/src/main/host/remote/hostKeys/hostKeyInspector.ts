import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifySshFailure, sshMessageForDisplay, type SshFailureReason } from '@shared/sshFailure';
import { HostInstallError } from '../install/HostInstaller';
import { parseKnownHostsLine, sha256Fingerprint, type CapturedHostKey, type HostKeyCapture } from './hostKeyCapture';
import {
  describeHostKeyConfig,
  englishMessagesEnv,
  globalKnownHostsOption,
  knownHostsFileList,
  requireSshDestination,
  type HostKeyConfig,
  type SshEnvironment,
} from '../sshCommand';

/**
 * Why Desktop could not read a machine's host key to show it: the step stays outside the app.
 * `notOffered`: ssh did not take one new key off the machine (its own message says why, e.g. a
 * jump host whose key is unknown). `mismatch`: what ssh wrote is not exactly the one key it
 * reported in the key exchange, so nothing is offered. `sshTooOld`: this computer's ssh refused
 * an option the run needs (accept-new is OpenSSH 7.6+).
 */
export class HostKeyUnavailableError extends Error {
  constructor(
    readonly reason: 'notOffered' | 'mismatch' | 'sshTooOld',
    message: string,
    readonly stderr = ''
  ) {
    super(message);
    this.name = 'HostKeyUnavailableError';
  }
}

/** What a check that accepted only the key shown says when the machine presents another. */
export const HOST_KEY_MISMATCH_DETAIL =
  'The machine presented a different host key from the one shown, so nothing was trusted.';

/**
 * Whether ssh refused a run that accepted only the key shown (besides the known ones) because the
 * machine presented another: OpenSSH reports a different key of the same type as changed, and one
 * of another type as unknown.
 */
export function presentedAnotherKey(error: unknown): boolean {
  if (!(error instanceof HostInstallError) || error.failure.kind !== 'sshFailed') return false;
  const reason = classifySshFailure(error.failure.stderrTail);
  return reason === 'hostKeyChanged' || reason === 'hostKeyUnknown';
}

export type RunResult = { code: number | null; stdout: string; stderr: string };
export type CommandRunner = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number }
) => Promise<RunResult>;

const runCommand: CommandRunner = (command, args, options) =>
  new Promise(resolve => {
    execFile(
      command,
      args,
      { env: options.env, signal: options.signal, timeout: options.timeoutMs, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? null : 0;
        resolve({ code, stdout, stderr });
      }
    );
  });

const STEP_TIMEOUT_MS = 20_000;
/** How ssh says it does not know an option: OpenSSH's "Bad configuration option", Windows builds' "Unsupported option". */
const OPTION_REFUSED = /Bad configuration option|unsupported option|command-line line \d+:/i;
const STOPPED_PAST_KEY_EXCHANGE = new Set<SshFailureReason>(['authFailed', 'passwordOnly', 'hostKeyUnknown']);

/**
 * The key ssh was shown, from its `-v` output: "debug1: Server host key: <type> SHA256:<hash>".
 * The last such line: a ProxyJump hop's ssh writes its own line to the same stderr, and it
 * finishes its key exchange before the outer ssh, whose key is the destination's, starts one.
 */
export function offeredKey(stderr: string): { keyType: string; fingerprint: string } | null {
  // Anchored to a whole line: text the server sends before key exchange is printed with a prefix.
  const matches = [
    ...stderr.replace(/\r/g, '').matchAll(/^debug1: Server host key: (\S+) (SHA256:[A-Za-z0-9+/]{43})$/gm),
  ];
  const last = matches.at(-1);
  return last ? { keyType: last[1], fingerprint: last[2] } : null;
}

/** The staging file's text; ssh creates it only when it takes a new key. */
async function readStaging(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export type HostKeyInspectorOptions = {
  environment(): Promise<SshEnvironment>;
  /** Desktop's own known_hosts files ssh checks besides the user's (DesktopKnownHosts). */
  knownHostsFiles(): string[];
  describe?(destination: string, environment: SshEnvironment): Promise<HostKeyConfig>;
  run?: CommandRunner;
  /** Where the one-run staging directory is made; the OS temp directory by default. */
  temporaryDirectory?: string;
};

/**
 * Reads the host key a machine presents without trusting it, to show the user. ssh connects the
 * way it always does for this destination (the user's config, any ProxyJump or ProxyCommand) with
 * sign-in turned off and `StrictHostKeyChecking=accept-new` pointed at a throwaway file, so it
 * writes the one new key it was shown there, under the name it looks the key up by, then stops at
 * sign-in. Every known_hosts file the user has is listed as a global file, so a key already known
 * writes nothing and a changed key is refused as usual. The user's files are read, never written;
 * recording a key is DesktopKnownHosts', after the user confirms.
 */
export class HostKeyInspector implements HostKeyCapture {
  private readonly run: CommandRunner;

  constructor(private readonly options: HostKeyInspectorOptions) {
    this.run = options.run ?? runCommand;
  }

  async capture(destination: string, signal: AbortSignal): Promise<CapturedHostKey> {
    const valid = requireSshDestination(destination);
    const environment = await this.options.environment();
    const config = await (this.options.describe ?? describeHostKeyConfig)(valid, environment);
    const staging = await mkdtemp(join(this.options.temporaryDirectory ?? tmpdir(), 'b4m-hostkey-'));
    try {
      const stagingFile = join(staging, 'known_hosts');
      const look = await this.run(environment.ssh, this.args(valid, config, stagingFile), {
        env: englishMessagesEnv(environment.env),
        signal,
        timeoutMs: STEP_TIMEOUT_MS,
      });
      signal.throwIfAborted();
      const written = (await readStaging(stagingFile)).split(/\r?\n/).filter(line => line.trim() !== '');
      if (written.length === 0) throw nothingWritten(look);
      const line = written.length === 1 ? parseKnownHostsLine(written[0]) : null;
      const offered = offeredKey(look.stderr);
      if (
        !line ||
        !offered ||
        offered.keyType !== line.keyType ||
        offered.fingerprint !== sha256Fingerprint(line.publicKey)
      ) {
        throw new HostKeyUnavailableError(
          'mismatch',
          'The host key ssh read is not the one it reported, so Desktop will not offer it.',
          sshMessageForDisplay(look.stderr)
        );
      }
      return {
        host: config.hostname,
        port: config.port,
        keyType: line.keyType,
        fingerprint: offered.fingerprint,
        knownHostsLine: written[0].trim(),
      };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private args(destination: string, config: HostKeyConfig, stagingFile: string): string[] {
    const knownFiles = [...config.userKnownHostsFiles, ...config.globalKnownHostsFiles];
    return [
      '-v',
      // -N: nothing runs on the machine even if it lets the run in without signing in.
      '-N',
      '-T',
      ...['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'],
      ...['-o', 'RemoteCommand=none', '-o', 'PermitLocalCommand=no', '-o', 'ClearAllForwardings=yes'],
      ...['-o', 'ForwardAgent=no', '-o', 'ForwardX11=no'],
      // Sign-in off, and no key file or agent touched: the run only needs the key exchange.
      ...['-o', 'PreferredAuthentications=none', '-o', 'PubkeyAuthentication=no', '-o', 'IdentitiesOnly=yes'],
      ...['-o', 'IdentityFile=none', '-o', 'IdentityAgent=none'],
      ...['-o', 'GSSAPIAuthentication=no', '-o', 'HostbasedAuthentication=no'],
      // accept-new writes only to the staging file, in plain text; CheckHostIP and UpdateHostKeys
      // would write besides it.
      ...['-o', 'StrictHostKeyChecking=accept-new', '-o', 'HashKnownHosts=no'],
      ...['-o', 'CheckHostIP=no', '-o', 'UpdateHostKeys=no'],
      ...['-o', `UserKnownHostsFile=${knownHostsFileList([], [stagingFile])}`],
      ...['-o', globalKnownHostsOption(knownFiles, this.options.knownHostsFiles())],
      '--',
      destination,
    ];
  }
}

/**
 * Why ssh wrote no key. An option this ssh does not know means it is too old for the run.
 * Stopping at sign-in means the key exchange passed, so the key was known already; an unknown
 * key here is a jump host's, checked under the user's own settings. Any other stop (a changed
 * key, refused, timed out) is that failure.
 */
function nothingWritten(look: RunResult): Error {
  const stderr = sshMessageForDisplay(look.stderr);
  if (OPTION_REFUSED.test(look.stderr)) {
    return new HostKeyUnavailableError(
      'sshTooOld',
      "This computer's ssh does not support reading a new host key for Desktop to show.",
      stderr
    );
  }
  if (look.code !== 0 && !STOPPED_PAST_KEY_EXCHANGE.has(classifySshFailure(look.stderr))) {
    return new HostInstallError({
      kind: 'sshFailed',
      detail: look.code === null ? 'ssh did not finish in time' : `ssh exited with code ${look.code}`,
      stderrTail: stderr,
    });
  }
  return new HostKeyUnavailableError('notOffered', 'ssh did not report a new host key to review.', stderr);
}
