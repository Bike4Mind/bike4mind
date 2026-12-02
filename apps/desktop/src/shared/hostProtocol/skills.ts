import { z } from 'zod';
import type { SkillsScope, SkillsState, SkillSummary } from '../skills';

/*
 * The skills a session on this host can run, for the composer's `/` picker (since 1.6, host
 * capability `skills`). The host lists its own catalog: the user's Claude folder on the host, the
 * session's project on the host and the host account's web skills. Bodies never cross the wire;
 * running `/name` expands it on the host, as turn/send already does.
 */

const MAX_PATH = 4096;
const directory = z.string().min(1).max(MAX_PATH);

const skillsScopeSchema = z.union([
  z.strictObject({ sessionId: z.string().min(1).max(64) }),
  z.strictObject({ draftDirectory: directory.nullable() }),
]) satisfies z.ZodType<SkillsScope>;

const skillSummarySchema = z.strictObject({
  name: z.string(),
  displayName: z.string().optional(),
  description: z.string(),
  argumentHint: z.string().optional(),
  source: z.enum(['global', 'project', 'account']),
  imported: z.boolean().optional(),
  filePath: z.string(),
}) satisfies z.ZodType<SkillSummary>;

const skillsStateSchema = z.strictObject({
  skills: z.array(skillSummarySchema),
  projectDirectory: z.string().nullable(),
  untrustedProject: z.string().nullable(),
}) satisfies z.ZodType<SkillsState>;

export const skillsMethods = {
  // An unknown session lists nothing, as the local IPC call does.
  'skills/list': {
    params: z.strictObject({ scope: skillsScopeSchema }),
    result: z.strictObject({ state: skillsStateSchema }),
  },
  // Trusts (or stops trusting) the scope's project to contribute skills, only while it is still
  // `expectedProjectDirectory`, the folder the picker showed; replies with the list as it then stands.
  'skills/setProjectTrusted': {
    params: z.strictObject({ scope: skillsScopeSchema, trusted: z.boolean(), expectedProjectDirectory: directory }),
    result: z.strictObject({ state: skillsStateSchema }),
  },
} as const;
