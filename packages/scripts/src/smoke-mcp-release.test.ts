import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { smoke } = vi.hoisted(() => ({ smoke: vi.fn(async () => ({ ok: true })) }));
vi.mock('./mcpReleaseSmoke/runMcpReleaseSmoke', () => ({ REQUEST_TIMEOUT_MS: 30_000, runMcpReleaseSmoke: smoke }));

const argv = process.argv;

beforeEach(() => {
  vi.resetModules();
  smoke.mockClear();
  vi.stubEnv('BASE_URL', 'https://smoke.example.test');
  vi.stubEnv('B4M_SMOKE_MCP_KEY', 'b4m_owner-test-key');
  vi.stubEnv('B4M_SMOKE_COMMENTER_KEY', 'b4m_commenter-test-key');
  vi.stubEnv('B4M_SMOKE_ORG_ID', 'org-test-id');
  vi.stubEnv('B4M_SMOKE_OWNER_TOKEN', undefined);
  vi.stubEnv('CONFIRM_TIMEOUT_MS', undefined);
  vi.stubEnv('POLL_INTERVAL_MS', undefined);
  vi.stubEnv('REQUEST_TIMEOUT_MS', undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(code => {
    throw new Error(`exit ${code}`);
  });
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function run(...args: string[]): Promise<void> {
  process.argv = [...argv.slice(0, 2), ...args];
  await import('./smoke-mcp-release');
}

describe('smoke:mcp-release CLI', () => {
  it.each(['--help', '-h'])('prints usage for %s without starting a configured smoke run', async flag => {
    await run(flag);
    expect(console.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Usage:'));
    expect(console.error).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
    expect(smoke).not.toHaveBeenCalled();
  });

  it('shows help before checking the environment', async () => {
    vi.stubEnv('BASE_URL', undefined);
    await run('--help');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('BASE_URL'));
    expect(smoke).not.toHaveBeenCalled();
  });

  it.each(['--unknown', 'extra'])('rejects %s without starting a configured smoke run', async arg => {
    await expect(run(arg)).rejects.toThrow('exit 2');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unexpected arguments'));
    expect(smoke).not.toHaveBeenCalled();
  });

  it('rejects a missing organization id', async () => {
    vi.stubEnv('B4M_SMOKE_ORG_ID', undefined);
    await expect(run()).rejects.toThrow('exit 2');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('B4M_SMOKE_ORG_ID is required'));
    expect(smoke).not.toHaveBeenCalled();
  });

  it('starts the smoke runner when called without arguments', async () => {
    await run();
    expect(smoke).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        baseUrl: 'https://smoke.example.test',
        mcpKey: 'b4m_owner-test-key',
        commenterKey: 'b4m_commenter-test-key',
        orgId: 'org-test-id',
      }),
      expect.anything()
    );
  });
});
