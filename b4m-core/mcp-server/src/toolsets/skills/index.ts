import { getSkill } from './getSkill';
import { listSkills } from './listSkills';
import { submitSkillVersion } from './submitSkillVersion';
import { updateSkill } from './updateSkill';

export const skillTools = [listSkills, getSkill, updateSkill, submitSkillVersion];
