import { agentRunJob } from './agentRun';
import { bobCompareJob, bobRunJob } from './bob';
import { chatReplyJob } from './chatReply';
import { confirmationJob } from './confirmation';
import { functionCallJob } from './functionCall';
import { imageJob } from './imageJob';
import { lakeFileJob } from './lakeFile';
import { researchRunJob } from './researchRun';
import type { JobKind } from './types';

export const JOB_KINDS: Readonly<Record<string, JobKind>> = Object.fromEntries(
  [
    confirmationJob,
    imageJob,
    chatReplyJob,
    functionCallJob,
    researchRunJob,
    agentRunJob,
    bobRunJob,
    bobCompareJob,
    lakeFileJob,
  ].map(kind => [kind.kind, kind])
);

export interface ParsedJob {
  kind: JobKind;
  id: string;
}

/** Splits `<kind>:<id>` and validates both before anything reaches a transport. Returns an error string on failure. */
export function parseJob(job: string): ParsedJob | string {
  const sep = job.indexOf(':');
  const name = sep > 0 ? job.slice(0, sep) : '';
  const kind = Object.hasOwn(JOB_KINDS, name) ? JOB_KINDS[name] : undefined;
  if (!kind)
    return `Unknown job ${JSON.stringify(job.slice(0, 80))}. Job ids look like <kind>:<id>; kinds: ${Object.keys(JOB_KINDS).join(', ')}.`;
  const id = kind.idSchema.safeParse(job.slice(sep + 1));
  return id.success
    ? { kind, id: id.data }
    : `Invalid id for ${kind.kind} job: ${id.error.issues[0]?.message ?? 'rejected'}.`;
}
