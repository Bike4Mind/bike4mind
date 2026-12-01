import { describe, expect, it } from 'vitest';
import { ArtifactOpenStep } from './ArtifactOpenStep';
import { CORE_TUTORIAL_STEPS } from './coreTutorialSteps';
import { GuidedPointStep } from './GuidedPointStep';
import { ModelSwitchStep } from './ModelSwitchStep';
import { ToolToggleStep } from './ToolToggleStep';

describe('CORE_TUTORIAL_STEPS', () => {
  it('registers core step renderers', () => {
    expect(CORE_TUTORIAL_STEPS['model-switch']).toBe(ModelSwitchStep);
    expect(CORE_TUTORIAL_STEPS['artifact-open']).toBe(ArtifactOpenStep);
    expect(CORE_TUTORIAL_STEPS['tool-toggle']).toBe(ToolToggleStep);
    expect(CORE_TUTORIAL_STEPS['guided-point']).toBe(GuidedPointStep);
  });
});
