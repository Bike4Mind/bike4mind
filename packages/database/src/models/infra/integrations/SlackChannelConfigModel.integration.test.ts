import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../../__test__/createMongoServer';
import { SlackChannelConfig, slackChannelConfigRepository } from './SlackChannelConfigModel';

/**
 * The API-posting opt-in (`POST /api/v1/slack/messages`): set only by an org owner, never moving a
 * channel's config to another workspace, and leaving the channel's model settings untouched.
 */

let server: Awaited<ReturnType<typeof createMongoServer>>;

const update = {
  slackTeamId: 'T-team-a',
  organizationId: 'org-a',
  apiPostEnabled: true,
  apiPostAllowedKeyIds: ['key-1'],
  configuredBy: 'owner-1',
};

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await SlackChannelConfig.createIndexes();
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 30000);

afterEach(async () => {
  await SlackChannelConfig.deleteMany({});
});

describe('SlackChannelConfigModel - API posting opt-in', () => {
  it('defaults to off on a config created by the model-config flow', async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', { slackTeamId: 'T-team-a', configuredBy: 'U1' });
    const config = await slackChannelConfigRepository.findByChannelId('C1');
    expect(config?.apiPostEnabled).toBe(false);
  });

  it('creates the config when absent, with the owner as configuredBy', async () => {
    const saved = await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);
    expect(saved).toMatchObject({
      channelId: 'C1',
      slackTeamId: 'T-team-a',
      apiPostEnabled: true,
      apiPostAllowedKeyIds: ['key-1'],
      configuredBy: 'owner-1',
    });
  });

  it('changes only the posting fields of an existing config', async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-a',
      configuredBy: 'U1',
      preferredModel: 'some-model',
    });

    const saved = await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);

    expect(saved).toMatchObject({ preferredModel: 'some-model', configuredBy: 'U1', apiPostEnabled: true });
  });

  it('refuses to re-home a channel configured under another workspace', async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', { slackTeamId: 'T-team-b', configuredBy: 'U1' });

    const saved = await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);

    expect(saved).toBeNull();
    const stored = await slackChannelConfigRepository.findByChannelId('C1');
    expect(stored).toMatchObject({ slackTeamId: 'T-team-b', apiPostEnabled: false });
  });

  it('lists only the enabled channels of one workspace', async () => {
    await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);
    await slackChannelConfigRepository.setApiPostingByChannelId('C2', { ...update, apiPostEnabled: false });
    await slackChannelConfigRepository.setApiPostingByChannelId('C3', { ...update, slackTeamId: 'T-team-b' });

    const enabled = await slackChannelConfigRepository.findApiPostEnabledBySlackTeamId('T-team-a');
    expect(enabled.map(config => config.channelId)).toEqual(['C1']);
  });

  it('refuses to let the model-config flow move an opted-in channel to another workspace', async () => {
    await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);

    const saved = await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-b',
      configuredBy: 'U2',
      preferredModel: 'm',
    });

    expect(saved).toBeNull();
    const stored = await slackChannelConfigRepository.findByChannelId('C1');
    expect(stored).toMatchObject({ slackTeamId: 'T-team-a', apiPostEnabled: true, apiPostAllowedKeyIds: ['key-1'] });
    expect(stored?.preferredModel).toBeUndefined();
  });

  it('moves a channel with API posting off to another workspace, clearing any leftover posting fields', async () => {
    await slackChannelConfigRepository.setApiPostingByChannelId('C1', {
      ...update,
      apiPostEnabled: false,
    });

    const saved = await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-b',
      configuredBy: 'U2',
    });

    expect(saved).toMatchObject({ slackTeamId: 'T-team-b', apiPostEnabled: false, apiPostAllowedKeyIds: [] });
    expect(saved?.apiPostOrganizationId).toBeUndefined();
  });

  it('keeps API posting when the model-config flow edits the channel within the same workspace', async () => {
    await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);

    await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-a',
      configuredBy: 'U2',
      preferredModel: 'm',
    });

    const stored = await slackChannelConfigRepository.findByChannelId('C1');
    expect(stored).toMatchObject({ apiPostEnabled: true, apiPostAllowedKeyIds: ['key-1'], preferredModel: 'm' });
  });

  it('never lets the model-config flow set the API-posting fields', async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-a',
      configuredBy: 'U1',
      apiPostEnabled: true,
      apiPostAllowedKeyIds: ['k'],
    });

    expect(await slackChannelConfigRepository.findByChannelId('C1')).toMatchObject({ apiPostEnabled: false });
  });

  it('records the granting organization on enable', async () => {
    const saved = await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);
    expect(saved?.apiPostOrganizationId).toBe('org-a');
  });

  it("clears a workspace's opt-ins on disconnect, or only other organizations' on reconnect", async () => {
    await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);
    await slackChannelConfigRepository.setApiPostingByChannelId('C2', { ...update, organizationId: 'org-old' });
    await slackChannelConfigRepository.setApiPostingByChannelId('C3', { ...update, slackTeamId: 'T-team-b' });

    expect(await slackChannelConfigRepository.clearApiPostingBySlackTeamId('T-team-a', 'org-a')).toEqual(['C2']);
    expect((await slackChannelConfigRepository.findByChannelId('C1'))?.apiPostEnabled).toBe(true);

    expect(await slackChannelConfigRepository.clearApiPostingBySlackTeamId('T-team-a')).toEqual(['C1']);
    expect(await slackChannelConfigRepository.findByChannelId('C1')).toMatchObject({
      apiPostEnabled: false,
      apiPostAllowedKeyIds: [],
    });
    expect((await slackChannelConfigRepository.findByChannelId('C1'))?.apiPostOrganizationId).toBeUndefined();
    expect((await slackChannelConfigRepository.findByChannelId('C3'))?.apiPostEnabled).toBe(true);
  });

  it('disables only an enabled record of the same workspace, and never creates one', async () => {
    expect(await slackChannelConfigRepository.disableApiPostingByChannelId('C-none', 'T-team-a')).toBeNull();
    expect(await slackChannelConfigRepository.findByChannelId('C-none')).toBeFalsy();

    await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);
    expect(await slackChannelConfigRepository.disableApiPostingByChannelId('C1', 'T-team-b')).toBeNull();
    expect((await slackChannelConfigRepository.findByChannelId('C1'))?.apiPostEnabled).toBe(true);

    const before = await slackChannelConfigRepository.disableApiPostingByChannelId('C1', 'T-team-a');
    expect(before?.apiPostEnabled).toBe(true);
    const after = await slackChannelConfigRepository.findByChannelId('C1');
    expect(after).toMatchObject({ apiPostEnabled: false, apiPostAllowedKeyIds: [] });
    expect(after?.apiPostOrganizationId).toBeUndefined();
  });

  it("removes model settings within one workspace and keeps a channel's API posting opt-in", async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-a',
      configuredBy: 'u',
      preferredModel: 'm',
    });
    expect(await slackChannelConfigRepository.removeModelConfigByChannelId('C1', 'T-team-b')).toBe(false);
    expect(await slackChannelConfigRepository.findByChannelId('C1')).toBeTruthy();
    expect(await slackChannelConfigRepository.removeModelConfigByChannelId('C1', 'T-team-a')).toBe(true);
    expect(await slackChannelConfigRepository.findByChannelId('C1')).toBeFalsy();

    await slackChannelConfigRepository.setApiPostingByChannelId('C2', update);
    await slackChannelConfigRepository.upsertByChannelId('C2', { slackTeamId: 'T-team-a', preferredModel: 'm' });
    expect(await slackChannelConfigRepository.removeModelConfigByChannelId('C2', 'T-team-a')).toBe(true);
    const kept = await slackChannelConfigRepository.findByChannelId('C2');
    expect(kept).toMatchObject({ apiPostEnabled: true, apiPostOrganizationId: 'org-a' });
    expect(kept?.preferredModel).toBeUndefined();
  });
});

describe('SlackChannelConfigModel - app read opt-in', () => {
  const readUpdate = {
    slackTeamId: 'T-team-a',
    organizationId: 'org-a',
    configuredBy: 'owner-1',
  };

  it('defaults to off on a config created by the model-config flow', async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', { slackTeamId: 'T-team-a', configuredBy: 'U1' });
    const config = await slackChannelConfigRepository.findByChannelId('C1');
    expect(config?.appReadEnabled).toBe(false);
  });

  it('creates the config when absent, with the granting organization and configuredBy', async () => {
    const saved = await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate);
    expect(saved).toMatchObject({
      channelId: 'C1',
      slackTeamId: 'T-team-a',
      appReadEnabled: true,
      appReadOrganizationId: 'org-a',
      configuredBy: 'owner-1',
    });
  });

  it('refuses to re-home a channel configured under another workspace', async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', { slackTeamId: 'T-team-b', configuredBy: 'U2' });
    expect(await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate)).toBeNull();
    const config = await slackChannelConfigRepository.findByChannelId('C1');
    expect(config).toMatchObject({ slackTeamId: 'T-team-b', appReadEnabled: false });
  });

  it('lists only the enabled channels of one workspace', async () => {
    await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate);
    await slackChannelConfigRepository.setAppReadByChannelId('C2', { ...readUpdate, slackTeamId: 'T-team-b' });
    await slackChannelConfigRepository.upsertByChannelId('C3', { slackTeamId: 'T-team-a', configuredBy: 'U1' });
    const enabled = await slackChannelConfigRepository.findAppReadEnabledBySlackTeamId('T-team-a');
    expect(enabled.map(c => c.channelId)).toEqual(['C1']);
  });

  it('disables only an enabled record of the same workspace, and never creates one', async () => {
    await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate);
    expect(await slackChannelConfigRepository.disableAppReadByChannelId('C1', 'T-team-b', 'org-a')).toBeNull();
    expect(await slackChannelConfigRepository.disableAppReadByChannelId('C9', 'T-team-a', 'org-a')).toBeNull();
    expect(await slackChannelConfigRepository.disableAppReadByChannelId('C1', 'T-team-a', 'org-b')).toBeNull();
    expect((await slackChannelConfigRepository.findByChannelId('C1'))?.appReadEnabled).toBe(true);
    expect(await SlackChannelConfig.countDocuments({ channelId: 'C9' })).toBe(0);

    const before = await slackChannelConfigRepository.disableAppReadByChannelId('C1', 'T-team-a', 'org-a');
    expect(before?.appReadEnabled).toBe(true);
    const after = await slackChannelConfigRepository.findByChannelId('C1');
    expect(after?.appReadEnabled).toBe(false);
    expect(after?.appReadOrganizationId).toBeUndefined();
    expect(await slackChannelConfigRepository.disableAppReadByChannelId('C1', 'T-team-a', 'org-a')).toBeNull();
  });

  it("clears a workspace's opt-ins on disconnect, or only other organizations' on reconnect", async () => {
    await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate);
    await slackChannelConfigRepository.setAppReadByChannelId('C2', { ...readUpdate, organizationId: 'org-b' });
    await slackChannelConfigRepository.setAppReadByChannelId('C3', { ...readUpdate, slackTeamId: 'T-team-b' });

    expect(await slackChannelConfigRepository.clearAppReadBySlackTeamId('T-team-a', 'org-a')).toEqual(['C2']);
    expect((await slackChannelConfigRepository.findByChannelId('C1'))?.appReadEnabled).toBe(true);

    expect(await slackChannelConfigRepository.clearAppReadBySlackTeamId('T-team-a')).toEqual(['C1']);
    expect((await slackChannelConfigRepository.findByChannelId('C1'))?.appReadEnabled).toBe(false);
    expect((await slackChannelConfigRepository.findByChannelId('C3'))?.appReadEnabled).toBe(true);
  });

  it('refuses to let the model-config flow move a read-enabled channel to another workspace', async () => {
    await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate);
    const result = await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-b',
      configuredBy: 'U2',
    });
    expect(result).toBeNull();
    expect(await slackChannelConfigRepository.findByChannelId('C1')).toMatchObject({
      slackTeamId: 'T-team-a',
      appReadEnabled: true,
      appReadOrganizationId: 'org-a',
    });
  });

  it('never lets the model-config flow set the app-read fields', async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-a',
      configuredBy: 'U1',
      appReadEnabled: true,
      appReadOrganizationId: 'org-x',
    });
    const config = await slackChannelConfigRepository.findByChannelId('C1');
    expect(config?.appReadEnabled).toBe(false);
    expect(config?.appReadOrganizationId).toBeUndefined();
  });

  it("removes model settings within one workspace and keeps a channel's app read opt-in", async () => {
    await slackChannelConfigRepository.upsertByChannelId('C1', {
      slackTeamId: 'T-team-a',
      configuredBy: 'U1',
      preferredModel: 'some-model',
    });
    await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate);

    expect(await slackChannelConfigRepository.removeModelConfigByChannelId('C1', 'T-team-a')).toBe(true);
    const config = await slackChannelConfigRepository.findByChannelId('C1');
    expect(config).toMatchObject({ appReadEnabled: true, appReadOrganizationId: 'org-a' });
    expect(config?.preferredModel).toBeUndefined();
  });

  it('keeps the two opt-ins independent of each other', async () => {
    await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);
    await slackChannelConfigRepository.setAppReadByChannelId('C1', readUpdate);

    await slackChannelConfigRepository.disableApiPostingByChannelId('C1', 'T-team-a');
    expect(await slackChannelConfigRepository.findByChannelId('C1')).toMatchObject({
      apiPostEnabled: false,
      appReadEnabled: true,
      appReadOrganizationId: 'org-a',
    });

    await slackChannelConfigRepository.setApiPostingByChannelId('C1', update);
    await slackChannelConfigRepository.clearAppReadBySlackTeamId('T-team-a');
    expect(await slackChannelConfigRepository.findByChannelId('C1')).toMatchObject({
      apiPostEnabled: true,
      apiPostAllowedKeyIds: ['key-1'],
      apiPostOrganizationId: 'org-a',
      appReadEnabled: false,
    });
  });
});
