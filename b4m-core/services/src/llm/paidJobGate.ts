import type { PaidSpendCheck } from '../generationJobs/createJob';

type JobInput = { checkPaidSpend?: PaidSpendCheck };
type CreateJob<Input extends JobInput, Result> = (input: Input) => Promise<Result>;

/**
 * Adds a turn's paid-spend check to the generation jobs its tools start. One gate covers every job kind of the turn
 * and runs the creates one at a time, so a check always sees the credit holds of the jobs started before it. Without
 * a check, everything is returned as given.
 */
export function createPaidJobGate(checkPaidSpend: PaidSpendCheck | undefined) {
  let previous: Promise<unknown> = Promise.resolve();

  const wrap = <Input extends JobInput, Result>(create: CreateJob<Input, Result>): CreateJob<Input, Result> => {
    if (!checkPaidSpend) return create;
    return input => {
      const result = previous.then(() => create({ ...input, checkPaidSpend }));
      // Only the order matters here; the caller handles the failure.
      previous = result.catch(() => undefined);
      return result;
    };
  };

  const wrapConfig = <Input extends JobInput, Result, Config extends { createJob: CreateJob<Input, Result> }>(
    config: Config & { createJob: CreateJob<Input, Result> }
  ): Config => (checkPaidSpend ? { ...config, createJob: wrap(config.createJob) } : config);

  return { wrap, wrapConfig };
}
