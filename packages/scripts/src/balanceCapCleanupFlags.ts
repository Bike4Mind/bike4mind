import { parseArgs } from 'node:util';

/** Reject destructive execution before deployment resources or database connections are loaded. */
export function parseBalanceCapCleanupFlags(args: string[]): { apply: boolean } {
  const { values } = parseArgs({
    args,
    options: {
      apply: { type: 'boolean', default: false },
      'confirm-prelaunch': { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.apply && !values['confirm-prelaunch']) {
    throw new Error('--apply requires --confirm-prelaunch: this one-time prelaunch cleanup removes paid credits too.');
  }
  return { apply: values.apply };
}
