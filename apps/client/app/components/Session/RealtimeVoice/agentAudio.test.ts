import { describe, it, expect, afterEach } from 'vitest';
import { muteAgentAudioElements, stopMutingLateAgentAudio } from './agentAudio';

const attachAudio = (stream: unknown) => {
  const el = document.createElement('audio');
  Object.defineProperty(el, 'srcObject', { value: stream, configurable: true });
  document.body.appendChild(el);
  return el;
};

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('agentAudio', () => {
  afterEach(() => {
    stopMutingLateAgentAudio();
    document.body.innerHTML = '';
  });

  it('mutes and unmutes only the audio elements that carry a stream', () => {
    const agent = attachAudio({});
    const other = attachAudio(null);

    muteAgentAudioElements(true);
    expect(agent.muted).toBe(true);
    expect(other.muted).toBe(false);

    muteAgentAudioElements(false);
    expect(agent.muted).toBe(false);
  });

  it('mutes an element attached while muted', async () => {
    muteAgentAudioElements(true);

    const late = attachAudio({});
    await flush();

    expect(late.muted).toBe(true);
  });

  it('leaves an element attached after unmuting alone', async () => {
    muteAgentAudioElements(true);
    muteAgentAudioElements(false);

    const late = attachAudio({});
    await flush();

    expect(late.muted).toBe(false);
  });

  it('leaves an element attached after it stopped watching alone, without unmuting the others', async () => {
    const agent = attachAudio({});
    muteAgentAudioElements(true);
    stopMutingLateAgentAudio();

    const late = attachAudio({});
    await flush();

    expect(late.muted).toBe(false);
    expect(agent.muted).toBe(true);
  });
});
