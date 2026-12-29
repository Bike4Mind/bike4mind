import { afterEach, describe, expect, it } from 'vitest';
import { configureLinkedFolderStore, setLinkedFolder } from '../linkedFolder';
import type { AuthoredSceneRunner } from './authoredSceneRunner';
import { sceneAuthoringFor } from './sceneContext';

const runner = (available: boolean) =>
  ({ probe: async () => (available ? { available } : { available, reason: 'no CLI.' }) }) as AuthoredSceneRunner;
const ON = { steps: {} };
const store = { readScenes: async () => null, writeScenes: async () => undefined };

afterEach(() => configureLinkedFolderStore(null));

describe('sceneAuthoringFor', () => {
  it('lets the director write scenes with local clips, a linked folder and a working renderer', async () => {
    setLinkedFolder('p1', '/work/app');
    expect((await sceneAuthoringFor('p1', ['clips'], ON, store, runner(true))).scenes).toBeDefined();
  });

  it('says what is missing otherwise', async () => {
    expect(await sceneAuthoringFor('p1', ['clips'], ON, store, runner(true))).toEqual({
      scenesOff: expect.stringMatching(/no project folder/),
    });
    setLinkedFolder('p1', '/work/app');
    expect(await sceneAuthoringFor('p1', ['images'], ON, store, runner(true))).toEqual({
      scenesOff: expect.stringMatching(/clips/),
    });
    expect(await sceneAuthoringFor('p1', ['clips'], ON, undefined, runner(true))).toEqual({
      scenesOff: expect.stringMatching(/saved/),
    });
    expect(await sceneAuthoringFor('p1', ['clips'], ON, store, runner(false))).toEqual({ scenesOff: 'no CLI.' });
  });

  it('reads nothing while animated clips are off, or the production cannot be read', async () => {
    setLinkedFolder('p1', '/work/app');
    for (const briefing of [{ steps: { clips: false } }, undefined]) {
      expect(await sceneAuthoringFor('p1', ['clips'], briefing, store, runner(true))).toEqual({
        scenesOff: expect.stringMatching(/clips/),
      });
    }
  });
});
