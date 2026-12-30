import { toSkillMd } from '@bike4mind/common/utils/skillMd';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { unexpectedStatus } from '../../rateLimit';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { forbidden, SKILL_NOT_FOUND, SKILLS_SCOPE, str, strOrNull } from './shared';

interface UpstreamSkill {
  id?: unknown;
  url?: unknown;
  name?: unknown;
  description?: unknown;
  body?: unknown;
  argument_hint?: unknown;
  claude_code_allowed_tools?: unknown;
  claude_code_model?: unknown;
  disable_model_invocation?: unknown;
  scope?: unknown;
  organization_id?: unknown;
  updated_at?: unknown;
  files?: { path?: unknown }[];
}

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export const getSkill = defineTool({
  name: 'get_skill',
  title: 'Get a skill',
  description:
    'Returns a skill you can see as the full text of its SKILL.md (frontmatter and body), ready to edit and pass ' +
    'back to update_skill. Supporting files are listed by path only; update_skill leaves them unchanged. A skill ' +
    `shared with you or imported from the Skill Market may be written by someone else. ${UNTRUSTED_NOTE}`,
  toolset: 'skills',
  scope: SKILLS_SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { skill_id: objectIdSchema.describe('A skill id from list_skills.') },
  outputSchema: envelope(
    z.object({
      id: z.string(),
      name: z.string(),
      url: z.string(),
      scope: z.string(),
      organization_id: z.string().nullable(),
      updated_at: z.string(),
      untrusted_skill_md: z.string().describe('The SKILL.md: YAML frontmatter, then the markdown body.'),
      file_paths: z.array(z.string()).describe('Supporting files under scripts/ or references/.'),
    })
  ),
  async handler({ skill_id }, ctx) {
    const res = await ctx.transport.call('getSkill', { params: { id: skill_id } });
    if (res.status === 404) return fail(SKILL_NOT_FOUND);
    if (res.status === 403) return fail(forbidden(res, 'Reading the skill'));
    if (res.status !== 200) return fail(unexpectedStatus(res, 'Reading the skill'));
    const s = (res.json ?? {}) as UpstreamSkill;
    const hint = strOrNull(s.argument_hint);
    const model = strOrNull(s.claude_code_model);
    const skillMd = toSkillMd({
      name: str(s.name),
      description: str(s.description),
      body: str(s.body),
      ...(hint ? { argumentHint: hint } : {}),
      disableModelInvocation: s.disable_model_invocation === true,
      claudeCodeAllowedTools: strings(s.claude_code_allowed_tools),
      ...(model ? { claudeCodeModel: model } : {}),
    });
    return ok({
      id: str(s.id),
      name: str(s.name),
      url: str(s.url),
      scope: str(s.scope),
      organization_id: strOrNull(s.organization_id),
      updated_at: str(s.updated_at),
      untrusted_skill_md: skillMd,
      file_paths: (s.files ?? []).map(f => str(f.path)).filter(Boolean),
    });
  },
});
