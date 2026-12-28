import { afterEach, describe, expect, it } from 'vitest';
import { configureLinkedFolderStore, setLinkedFolder } from '../linkedFolder';
import type { AuthoredSceneRunner } from './authoredSceneRunner';
import { sceneAuthoringFor } from './sceneContext';

const runner = (available: boolean) =>
  ({ probe: async () => (available ? { available } : { available, reason: 'no CLI.' }) }) as AuthoredSceneRunner;
const store = { readScenes: async () => null, writeScenes: async () => undefined };

afterEach(() => configureLinkedFolderStore(null));

describe('sceneAuthoringFor', () => {
  it('lets the director write scenes with local clips, a linked folder and a working renderer', async () => {
    setLinkedFolder('p1', '/work/app');
    expect((await sceneAuthoringFor('p1', ['clips'], store, runner(true))).scenes).toBeDefined();
  });

  it('says what is missing otherwise', async () => {
    expect(await sceneAuthoringFor('p1', ['clips'], store, runner(true))).toEqual({
      scenesOff: expect.stringMatching(/no project folder/),
    });
    setLinkedFolder('p1', '/work/app');
    expect(await sceneAuthoringFor('p1', ['images'], store, runner(true))).toEqual({
      scenesOff: expect.stringMatching(/clips/),
    });
    expect(await sceneAuthoringFor('p1', ['clips'], undefined, runner(true))).toEqual({
      scenesOff: expect.stringMatching(/saved/),
    });
    expect(await sceneAuthoringFor('p1', ['clips'], store, runner(false))).toEqual({ scenesOff: 'no CLI.' });
  });
});
