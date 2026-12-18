import type { TutorialModuleIntro } from '../../types';
import { DEEP_RESEARCH_PROMPT } from './steps';

export const deepResearchModule: TutorialModuleIntro = {
  id: 'deep-research',
  title: 'Research a big question',
  pitch: 'Turn on Deep Research and read the sourced report it writes.',
  openingPrompt: DEEP_RESEARCH_PROMPT,
};
