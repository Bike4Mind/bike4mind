import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { VoiceCall, voiceCallRepository, type VoiceCallProvider } from './VoiceCallModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await VoiceCall.createCollection();
  await VoiceCall.createIndexes();
});

beforeEach(async () => {
  await VoiceCall.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const FROM = new Date('2026-12-18T00:00:00Z');
const TO = new Date('2026-12-25T00:00:00Z');
const at = (base: Date, seconds: number) => new Date(base.getTime() + seconds * 1000);

const record = (
  connectedAt: Date,
  endedAt: Date,
  overrides: { userId?: string; chargedCredits?: number; provider?: VoiceCallProvider } = {}
) =>
  voiceCallRepository.recordEnded({
    userId: overrides.userId ?? 'u1',
    sessionId: `s-${connectedAt.getTime()}-${endedAt.getTime()}`,
    provider: overrides.provider ?? 'elevenlabs',
    connectedAt,
    endedAt,
    chargedCredits: overrides.chargedCredits ?? 20,
    holdStartedAt: connectedAt,
  });

const completed = (minSeconds = 30) => voiceCallRepository.hasCompletedCallBetween('u1', FROM, TO, minSeconds);

describe('voiceCallRepository.hasCompletedCallBetween', () => {
  it('counts a call that connected and ended inside the window for long enough', async () => {
    await record(at(FROM, 3600), at(FROM, 3645));
    expect(await completed()).toBe(true);
  });

  it('does not count a call that has not ended (no row is written until it settles)', async () => {
    expect(await completed()).toBe(false);
  });

  it('counts only the time inside the window for a call that started before it', async () => {
    await record(at(FROM, -600), at(FROM, 20));
    expect(await completed()).toBe(false);

    await record(at(FROM, -600), at(FROM, 40));
    expect(await completed()).toBe(true);
  });

  it('does not count a call that ended at or after the window end', async () => {
    await record(at(TO, -120), at(TO, 60));
    await record(at(TO, -120), TO);
    expect(await completed()).toBe(false);
  });

  it('needs the minimum connected time, a charge, and the same user', async () => {
    await record(at(FROM, 3600), at(FROM, 3610));
    await record(at(FROM, 7200), at(FROM, 7260), { chargedCredits: 0 });
    await record(at(FROM, 9000), at(FROM, 9060), { userId: 'someone-else' });
    expect(await completed()).toBe(false);
  });

  it('keeps one row per call when settlers race or repeat', async () => {
    const connectedAt = at(FROM, 3600);
    await Promise.all([record(connectedAt, at(FROM, 3645)), record(connectedAt, at(FROM, 3645))]);
    expect(await VoiceCall.countDocuments()).toBe(1);
    expect((await VoiceCall.findOne().lean())?.connectedSeconds).toBe(45);
  });
});

describe('voiceCallRepository.findUsageSince', () => {
  const find = () => voiceCallRepository.findUsageSince('u1', 'elevenlabs', FROM);

  it("returns the user's calls on the provider that settled at or after the start, oldest first", async () => {
    await record(at(FROM, 300), at(FROM, 310));
    await record(at(FROM, -120), FROM);
    await record(at(FROM, -600), at(FROM, -300));
    await record(at(FROM, 60), at(FROM, 120), { userId: 'someone-else' });
    await record(at(FROM, 180), at(FROM, 240), { provider: 'openai' });
    expect(await find()).toMatchObject([
      { startedAt: at(FROM, -120), endedAt: FROM, settledUntil: FROM, openConversationId: null },
      { startedAt: at(FROM, 300), endedAt: at(FROM, 310), settledUntil: at(FROM, 310) },
    ]);
  });

  it('gives the usage span once stored, and leaves the settled times and the charge alone', async () => {
    await voiceCallRepository.recordEnded({
      userId: 'u1',
      sessionId: 's1',
      provider: 'elevenlabs',
      connectedAt: at(FROM, 60),
      endedAt: at(FROM, 90),
      usageEndedAt: at(FROM, 110),
      openConversationId: 'conv_1',
      chargedCredits: 20,
      holdStartedAt: at(FROM, 50),
    });
    const [call] = await find();
    expect(call).toMatchObject({
      startedAt: at(FROM, 60),
      endedAt: at(FROM, 110),
      settledUntil: at(FROM, 90),
      openConversationId: 'conv_1',
    });

    await voiceCallRepository.recordUsageSpan(call.callId, { startedAt: at(FROM, 65), endedAt: at(FROM, 200) });
    expect(await find()).toEqual([
      {
        callId: call.callId,
        startedAt: at(FROM, 65),
        endedAt: at(FROM, 200),
        settledUntil: at(FROM, 90),
        openConversationId: null,
      },
    ]);
    expect(await VoiceCall.findOne().lean()).toMatchObject({
      connectedAt: at(FROM, 60),
      endedAt: at(FROM, 90),
      connectedSeconds: 30,
      chargedCredits: 20,
    });
  });
});
