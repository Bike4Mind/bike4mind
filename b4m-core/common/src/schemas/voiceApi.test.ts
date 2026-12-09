import { describe, it, expect } from 'vitest';
import { VoiceClientBootstrapSchema } from './voiceApi';

const bootstrap = {
  transport: 'elevenlabs-conversational',
  signedUrl: 'wss://example.test/convai?sig=1',
  agentId: 'agent_123',
  sessionToken: 'signed-session-token',
};

describe('VoiceClientBootstrapSchema', () => {
  it('carries the conversation token of a WebRTC call', () => {
    expect(VoiceClientBootstrapSchema.parse({ ...bootstrap, conversationToken: 'livekit-token' })).toEqual({
      ...bootstrap,
      conversationToken: 'livekit-token',
    });
  });

  it('accepts a bootstrap without one', () => {
    expect(VoiceClientBootstrapSchema.parse(bootstrap)).toEqual(bootstrap);
  });
});
