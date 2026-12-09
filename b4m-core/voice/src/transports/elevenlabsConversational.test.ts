import { describe, expect, it } from 'vitest';
import type { ChatModelName } from '@bike4mind/common';
import { usdToCredits } from '@bike4mind/utils';
import {
  ELEVENLABS_CONVERSATIONAL_USD_PER_MINUTE,
  createElevenLabsConversationalTransport,
  estimateElevenLabsConversationalCost,
} from './elevenlabsConversational';

describe('estimateElevenLabsConversationalCost', () => {
  it('prices a minute at the default per-minute rate', () => {
    expect(estimateElevenLabsConversationalCost(60)).toEqual({
      voiceMinutesUpperBound: 1,
      creditsToReserve: usdToCredits(ELEVENLABS_CONVERSATIONAL_USD_PER_MINUTE),
    });
  });

  it('keeps the hold sized as before: five minutes at $0.20/min through usdToCredits', () => {
    const transport = createElevenLabsConversationalTransport({ apiKey: 'k', agentId: 'a' });
    expect(transport.estimateCost(300)).toEqual({ voiceMinutesUpperBound: 5, creditsToReserve: usdToCredits(1) });
  });

  it('shows a per-minute price that is exactly a fifth of the five-minute hold at the default rate', () => {
    // The start control displays the 1-minute figure and the server holds the 5-minute one; each is
    // rounded up separately, so a repricing that breaks this divisibility shows up here.
    expect(estimateElevenLabsConversationalCost(60).creditsToReserve * 5).toBe(
      estimateElevenLabsConversationalCost(300).creditsToReserve
    );
  });

  it('is what the transport reserves, at the default and at an overridden rate', () => {
    const transport = createElevenLabsConversationalTransport({ apiKey: 'k', agentId: 'a' });
    expect(transport.estimateCost(300)).toEqual(estimateElevenLabsConversationalCost(300));

    const pricier = createElevenLabsConversationalTransport({ apiKey: 'k', agentId: 'a', usdPerMinuteUpperBound: 1 });
    expect(pricier.estimateCost(300)).toEqual(estimateElevenLabsConversationalCost(300, 1));
  });
});

describe('createSession', () => {
  const input = {
    userId: 'u1',
    organizationId: 'o1',
    sessionId: 's1',
    reasoningModelId: 'model' as ChatModelName,
    tools: [],
    systemPrompt: '',
    sessionToken: 'session-token',
  };

  /** Answers each ElevenLabs endpoint by path; a missing entry is a 500. */
  function fakeFetch(bodies: Record<string, unknown>) {
    const urls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      urls.push(String(url));
      const path = new URL(String(url)).pathname;
      return path in bodies ? Response.json(bodies[path]) : new Response('boom', { status: 500 });
    }) as typeof fetch;
    return { fetchImpl, urls };
  }

  const SIGNED_URL_PATH = '/v1/convai/conversation/get-signed-url';
  const TOKEN_PATH = '/v1/convai/conversation/token';

  it('hands the client a signed URL and no token by default', async () => {
    const { fetchImpl, urls } = fakeFetch({ [SIGNED_URL_PATH]: { signed_url: 'wss://signed' } });
    const transport = createElevenLabsConversationalTransport({ apiKey: 'k', agentId: 'agent 1', fetchImpl });

    const { clientBootstrap } = await transport.createSession(input);

    expect(clientBootstrap).toEqual({
      transport: 'elevenlabs-conversational',
      signedUrl: 'wss://signed',
      agentId: 'agent 1',
      sessionToken: 'session-token',
    });
    expect(urls).toEqual([`https://api.elevenlabs.io${SIGNED_URL_PATH}?agent_id=agent%201`]);
  });

  it('adds a conversation token for the same agent when calls connect over WebRTC', async () => {
    const { fetchImpl, urls } = fakeFetch({
      [SIGNED_URL_PATH]: { signed_url: 'wss://signed' },
      [TOKEN_PATH]: { token: 'livekit-token' },
    });
    const transport = createElevenLabsConversationalTransport({
      apiKey: 'k',
      agentId: 'agent 1',
      webRtc: true,
      fetchImpl,
    });

    const { clientBootstrap } = await transport.createSession(input);

    expect(clientBootstrap).toMatchObject({ signedUrl: 'wss://signed', conversationToken: 'livekit-token' });
    expect(urls).toContain(`https://api.elevenlabs.io${TOKEN_PATH}?agent_id=agent%201`);
  });

  // The signed URL alone still connects the call, so a token that cannot be minted must not fail it.
  it.each([
    [
      'the token request fails',
      { [SIGNED_URL_PATH]: { signed_url: 'wss://signed' } },
      /conversation token fetch failed: 500/,
    ],
    [
      'the reply carries no token',
      { [SIGNED_URL_PATH]: { signed_url: 'wss://signed' }, [TOKEN_PATH]: {} },
      /missing token/,
    ],
  ])('falls back to the signed URL and reports why when %s', async (_case, bodies, reason) => {
    const { fetchImpl } = fakeFetch(bodies);
    const unavailable: unknown[] = [];
    const transport = createElevenLabsConversationalTransport({
      apiKey: 'k',
      agentId: 'a',
      webRtc: true,
      onWebRtcUnavailable: error => unavailable.push(error),
      fetchImpl,
    });

    const { clientBootstrap } = await transport.createSession(input);

    expect(clientBootstrap).toMatchObject({ signedUrl: 'wss://signed' });
    expect(clientBootstrap).not.toHaveProperty('conversationToken');
    expect(unavailable).toHaveLength(1);
    expect(String(unavailable[0])).toMatch(reason);
  });

  it('still fails the session when the signed URL cannot be minted', async () => {
    const { fetchImpl } = fakeFetch({ [TOKEN_PATH]: { token: 'livekit-token' } });
    const transport = createElevenLabsConversationalTransport({ apiKey: 'k', agentId: 'a', webRtc: true, fetchImpl });

    await expect(transport.createSession(input)).rejects.toThrow(/signed-url fetch failed: 500/);
  });
});
