import { sshChildEnv, type SshSetup } from '@bike4mind/local-models/servers';
import {
  describeHostKeyConfig,
  hostKeyOptions,
  resolveSshEnvironment,
  type HostKeyConfig,
  type SshEnvironment,
} from '../host/remote/sshCommand';

export type ModelServerSshSetupOptions = {
  /** Desktop's own known_hosts (DesktopKnownHosts): the host keys the user confirmed in Remote Connections. */
  knownHostsFiles: string[];
  environment?(): Promise<SshEnvironment>;
  describe?(destination: string, environment: SshEnvironment): Promise<HostKeyConfig>;
  platform?: NodeJS.Platform;
};

/**
 * The SshDeps.setup for model servers over SSH: the same ssh program, PATH and host-key options as Remote
 * Connections (sshCommand.ts sshProcess), so a key is trusted, or refused, the same way on both. The user's
 * global known_hosts files come from `ssh -G` of that ssh, run with the model-servers environment allowlist.
 */
export function modelServerSshSetup(options: ModelServerSshSetupOptions): (destination: string) => Promise<SshSetup> {
  const platform = options.platform ?? process.platform;
  return async destination => {
    const resolved = await (options.environment ?? resolveSshEnvironment)();
    const environment = { ssh: resolved.ssh, env: sshChildEnv(resolved.env, platform) };
    const { globalKnownHostsFiles } = await (options.describe ?? describeHostKeyConfig)(destination, environment);
    return {
      command: environment.ssh,
      env: environment.env,
      hostKeyOptions: hostKeyOptions(globalKnownHostsFiles, options.knownHostsFiles, platform).filter(
        arg => arg !== '-o'
      ),
    };
  };
}
