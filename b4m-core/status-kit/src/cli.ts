import { parseArgs } from 'node:util';
import { DEFAULT_CONFORMANCE_TIMEOUT_MS, runConformance, type ConformanceOutcome } from './conformance';

export const DEFAULT_TOKEN_ENV = 'STATUS_DETAIL_TOKEN';

export const USAGE = `Usage: b4m-status-kit-conformance <status url> [options]

Checks a deployed status endpoint against the status-kit contract.
Exits 0 when it conforms, 1 when a check fails, 2 on a usage error.

Options:
  --token-env <name>  environment variable holding the detail token (default ${DEFAULT_TOKEN_ENV});
                      without it the detailed-tier check is skipped
  --timeout <ms>      per-request timeout (default ${DEFAULT_CONFORMANCE_TIMEOUT_MS})
  --json              print the report as JSON
  -h, --help          show this help`;

export interface CliIo {
  env: Record<string, string | undefined>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  fetch?: typeof fetch;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const LABELS: Record<ConformanceOutcome, string> = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP' };

function usageError(io: CliIo, message: string): number {
  io.stderr(`b4m-status-kit-conformance: ${message}\n\n${USAGE}`);
  return 2;
}

export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        'token-env': { type: 'string', default: DEFAULT_TOKEN_ENV },
        timeout: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    return usageError(io, error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  if (positionals.length !== 1) return usageError(io, 'expected exactly one status URL');

  let url: URL;
  try {
    url = new URL(positionals[0]);
  } catch {
    return usageError(io, `not a URL: ${positionals[0]}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return usageError(io, 'the URL must be http or https');

  let timeoutMs: number | undefined;
  if (values.timeout !== undefined) {
    timeoutMs = Number(values.timeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) return usageError(io, '--timeout must be a positive integer');
  }

  const detailToken = io.env[values['token-env']] || undefined;
  if (detailToken && url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    return usageError(io, 'refusing to send the detail token over plain http; use https');
  }

  const report = await runConformance({ target: url, detailToken, timeoutMs, fetch: io.fetch });

  if (values.json) {
    io.stdout(JSON.stringify(report, null, 2));
  } else {
    for (const result of report.results) {
      io.stdout(`${LABELS[result.outcome]}  ${result.name}${result.message ? `: ${result.message}` : ''}`);
    }
    const count = (outcome: ConformanceOutcome) => report.results.filter(r => r.outcome === outcome).length;
    io.stdout(
      `\n${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped against ${url.origin}${url.pathname}`
    );
    if (!detailToken) io.stdout(`Set ${values['token-env']} to also check the detailed tier.`);
  }
  return report.ok ? 0 : 1;
}
