import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { classifySshFailure, sshMessageForDisplay } from '@shared/sshFailure';
import { HostInstallError } from '../install/HostInstaller';
import { formatKnownHostsLine, sha256Fingerprint, type CapturedHostKey, type HostKeyCapture } from './hostKeyCapture';
import {
  describeHostKeyConfig,
  englishMessagesEnv,
  hostKeyOptions,
  requireSshDestination,
  type HostKeyConfig,
  type SshEnvironment,
} from '../sshCommand';

/**
 * Why Desktop could not read a machine's host key to show it: the step stays outside the app.
 * `proxied`: ssh-keyscan cannot go through a ProxyJump or ProxyCommand. `notOffered`: ssh did
 * not report an unknown key (its own message says why). `mismatch`: the key ssh-keyscan read is
 * not the one ssh was shown, so neither is offered.
 */
export class HostKeyUnavailableError extends Error {
  constructor(
    readonly reason: 'proxied' | 'notOffered' | 'mismatch' | 'scanFailed',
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
/** A host name ssh -G reported, safe as ssh-keyscan's argument (also passed after `--`). */
const SCAN_HOST = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/;

/** The key ssh was shown, from its `-v` output: "debug1: Server host key: <type> SHA256:<hash>". */
export function offeredKey(stderr: string): { keyType: string; fingerprint: string } | null {
  // Anchored to a whole line: text the server sends before key exchange is printed with a prefix.
  const match = /^debug1: Server host key: (\S+) (SHA256:[A-Za-z0-9+/]{43})$/m.exec(stderr.replace(/\r/g, ''));
  return match ? { keyType: match[1], fingerprint: match[2] } : null;
}

/** `ssh-keyscan` output lines: "<name> <type> <base64>". */
export function scannedKeys(stdout: string): { keyType: string; publicKey: string }[] {
  return stdout.split(/\r?\n/).flatMap(line => {
    const [, keyType, publicKey] = line.trim().split(/\s+/);
    return line.startsWith('#') || !keyType || !publicKey ? [] : [{ keyType, publicKey }];
  });
}

export type HostKeyInspectorOptions = {
  environment(): Promise<SshEnvironment>;
  /** Desktop's own known_hosts files ssh checks besides the user's (DesktopKnownHosts). */
  knownHostsFiles(): string[];
  describe?(destination: string, environment: SshEnvironment): Promise<HostKeyConfig>;
  run?: CommandRunner;
};

/**
 * Reads the host key a machine presents without trusting it, to show the user. ssh itself, run
 * strictly with sign-in turned off, reports the type and fingerprint of the key it was shown and
 * stops there; ssh-keyscan reads the keys themselves, and only the one with that fingerprint is
 * offered. Nothing is written here: recording a key is HostKeyTrust's, after the user confirms.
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
    if (config.proxy) {
      throw new HostKeyUnavailableError(
        'proxied',
        'This machine is reached through another machine (ProxyJump or ProxyCommand), so Desktop cannot read its host key to show it.'
      );
    }
    const env = englishMessagesEnv(environment.env);
    const look = await this.run(
      environment.ssh,
      [
        '-v',
        '-T',
        ...['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'],
        ...['-o', 'PubkeyAuthentication=no', '-o', 'GSSAPIAuthentication=no', '-o', 'HostbasedAuthentication=no'],
        ...hostKeyOptions(config.globalKnownHostsFiles, this.options.knownHostsFiles()),
        '--',
        valid,
        'exit',
      ],
      { env, signal, timeoutMs: STEP_TIMEOUT_MS }
    );
    signal.throwIfAborted();
    if (look.code !== 0 && classifySshFailure(look.stderr) !== 'hostKeyUnknown') {
      // ssh stopped for another reason (refused, timed out, ...): that failure, classified as usual.
      throw new HostInstallError({
        kind: 'sshFailed',
        detail: `ssh exited with code ${look.code}`,
        stderrTail: sshMessageForDisplay(look.stderr),
      });
    }
    // No fingerprint from ssh's own key exchange means none to show: a scan alone is never offered.
    const offered = offeredKey(look.stderr);
    if (!offered || look.code === 0) {
      throw new HostKeyUnavailableError(
        'notOffered',
        'ssh did not report a host key to review.',
        sshMessageForDisplay(look.stderr)
      );
    }
    if (!SCAN_HOST.test(config.hostname)) {
      throw new HostKeyUnavailableError('scanFailed', 'Desktop cannot read the host key of this address.');
    }
    const scan = await this.run(
      join(dirname(environment.ssh), process.platform === 'win32' ? 'ssh-keyscan.exe' : 'ssh-keyscan'),
      ['-T', '10', '-p', String(config.port), '--', config.hostname],
      { env, signal, timeoutMs: STEP_TIMEOUT_MS }
    );
    signal.throwIfAborted();
    const match = scannedKeys(scan.stdout).find(key => sha256Fingerprint(key.publicKey) === offered.fingerprint);
    if (!match) {
      throw new HostKeyUnavailableError(
        scan.stdout.trim() === '' ? 'scanFailed' : 'mismatch',
        scan.stdout.trim() === ''
          ? 'Desktop could not read the host key to show it.'
          : 'The machine showed a different host key to a second look, so Desktop will not offer either.',
        sshMessageForDisplay(scan.stderr)
      );
    }
    return {
      host: config.hostname,
      port: config.port,
      keyType: match.keyType,
      fingerprint: offered.fingerprint,
      knownHostsLine: formatKnownHostsLine({ name: config.knownHostsName, ...match }),
    };
  }
}
