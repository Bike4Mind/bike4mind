import { parseArgs } from 'node:util';
import { hasSelection } from './plan';
import type { RunOptions } from './run';

// Must stay in sync with sst.config.ts (`app.name`, `providers.aws.region`).
const DEFAULT_APP = 'bike4mind';
const DEFAULT_REGION = 'us-east-2';
const PRODUCTION_STAGE = 'production';

export const HELP_TEXT = `Pause or resume queue consumers and scheduled jobs at their AWS event source, without a deploy.

Usage:
  pnpm --filter @bike4mind/scripts runtime-pause status --stage <stage>
  pnpm --filter @bike4mind/scripts runtime-pause pause  --stage <stage> --queue <name> --reason <text> [--apply]
  pnpm --filter @bike4mind/scripts runtime-pause resume --stage <stage> --all-jobs [--apply]

Selecting (pause and resume; repeat --queue and --job as needed):
  --queue <name>          A queue consumer by its SST queue name, e.g. fabFileVectorize.
  --job <name>            A scheduled job by its SST cron name, e.g. spendMonitor.
  --all-queues            Every queue consumer on the stage.
  --all-jobs              Every scheduled job on the stage.

Options:
  --stage <stage>         Required. The SST stage.
  --reason <text>         Required for pause. Stored on the resource and shown by status.
  --apply                 Make the changes. Without it the command prints the plan and changes nothing.
  --confirm-production    Also required to --apply on the production stage.
  --region <region>       Default ${DEFAULT_REGION}.
  --app <name>            Default ${DEFAULT_APP}.
  -h, --help              Show this help.

status exits non-zero when a paused resource has drifted back to enabled.
Runbook: docs/runtime-pause.md`;

export type ParsedArgs = { help: true } | { help: false; run: RunOptions; stage: string; region: string; app: string };

const COMMANDS = ['status', 'pause', 'resume'] as const;
type Command = (typeof COMMANDS)[number];

function isCommand(value: string | undefined): value is Command {
  return COMMANDS.some(command => command === value);
}

export function parseRuntimePauseArgs(args: string[], now: Date): ParsedArgs {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      stage: { type: 'string' },
      region: { type: 'string', default: DEFAULT_REGION },
      app: { type: 'string', default: DEFAULT_APP },
      queue: { type: 'string', multiple: true, default: [] },
      job: { type: 'string', multiple: true, default: [] },
      'all-queues': { type: 'boolean', default: false },
      'all-jobs': { type: 'boolean', default: false },
      reason: { type: 'string' },
      apply: { type: 'boolean', default: false },
      'confirm-production': { type: 'boolean', default: false },
    },
  });
  if (values.help) return { help: true };

  const [command, ...extra] = positionals;
  if (!isCommand(command) || extra.length > 0) {
    throw new Error(`Expected one command: ${COMMANDS.join(', ')}.`);
  }
  const stage = values.stage?.trim();
  if (!stage) throw new Error('--stage is required.');

  const base = { help: false as const, stage, region: values.region, app: values.app };
  if (command === 'status') return { ...base, run: { command } };

  const selector = {
    queues: values.queue,
    jobs: values.job,
    allQueues: values['all-queues'],
    allJobs: values['all-jobs'],
  };
  if (!hasSelection(selector)) {
    throw new Error('Select something: --queue, --job, --all-queues or --all-jobs.');
  }
  if (values.apply && stage === PRODUCTION_STAGE && !values['confirm-production']) {
    throw new Error('Applying to production also needs --confirm-production.');
  }

  if (command === 'resume') return { ...base, run: { command, selector, apply: values.apply } };

  const reason = values.reason?.trim();
  if (!reason) throw new Error('--reason is required for pause.');
  return { ...base, run: { command, selector, apply: values.apply, reason, now } };
}
