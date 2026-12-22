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

describe('voiceCallRepository.sumConnectedSecondsSince', () => {
  const sum = () => voiceCallRepository.sumConnectedSecondsSince('u1', 'elevenlabs', FROM);

  it('is 0 without a finished call', async () => {
    expect(await sum()).toBe(0);
  });

  it('adds up every call finished since the start', async () => {
    await record(at(FROM, 3600), at(FROM, 3645));
    await record(at(FROM, 7200), at(FROM, 7500));
    expect(await sum()).toBe(345);
  });

  it('counts only the time after the start for a call that straddles it', async () => {
    await record(at(FROM, -200), at(FROM, 40));
    expect(await sum()).toBe(40);
  });

  it('counts nothing for a call that ended before the start or exactly at it', async () => {
    await record(at(FROM, -600), at(FROM, -300));
    await record(at(FROM, -120), FROM);
    expect(await sum()).toBe(0);
  });

  it("leaves out other users' calls and other providers", async () => {
    await record(at(FROM, 60), at(FROM, 120), { userId: 'someone-else' });
    await record(at(FROM, 180), at(FROM, 240), { provider: 'openai' });
    await record(at(FROM, 300), at(FROM, 310));
    expect(await sum()).toBe(10);
  });
});
