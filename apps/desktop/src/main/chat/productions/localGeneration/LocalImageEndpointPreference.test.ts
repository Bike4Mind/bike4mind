import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import { LocalImageEndpointPreference } from './LocalImageEndpointPreference';
import { registerLocalImageEndpointIpc } from './localImageEndpointIpc';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'local-image-endpoint-'));
  file = join(dir, 'local-image-endpoint.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('LocalImageEndpointPreference', () => {
  it('reads as unset before it has a file, and when the file is missing or bad', async () => {
    const preference = new LocalImageEndpointPreference();
    expect(await preference.read()).toBeNull();
    preference.useFile(file);
    expect(await preference.read()).toBeNull();
    await writeFile(file, '{ nope');
    preference.useFile(file);
    expect(await preference.read()).toBeNull();
  });

  it('saves a normalized URL and reads it back from disk', async () => {
    const preference = new LocalImageEndpointPreference();
    preference.useFile(file);
    expect(await preference.record(' http://127.0.0.1:7860/ ')).toBe('http://127.0.0.1:7860');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ endpoint: 'http://127.0.0.1:7860' });
    const fresh = new LocalImageEndpointPreference();
    fresh.useFile(file);
    expect(await fresh.read()).toBe('http://127.0.0.1:7860');
    expect(await preference.record('')).toBeNull();
  });
});

describe('local image endpoint IPC', () => {
  const register = () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const preference = new LocalImageEndpointPreference();
    preference.useFile(file);
    registerLocalImageEndpointIpc(
      {
        handle: (channel, handler) =>
          void handlers.set(channel, handler as (event: unknown, ...args: unknown[]) => unknown),
      },
      preference
    );
    return handlers;
  };

  it('saves a valid URL and keeps the old one with the reason for a refused one', async () => {
    const handlers = register();
    const set = handlers.get(IPC_CHANNELS.chatSetLocalImageEndpoint);
    expect(await set?.({}, 'http://127.0.0.1:7860')).toEqual({ endpoint: 'http://127.0.0.1:7860' });
    expect(await set?.({}, 'ftp://example.test')).toEqual({
      endpoint: 'http://127.0.0.1:7860',
      error: 'The URL must start with http or https.',
    });
    expect(await handlers.get(IPC_CHANNELS.chatGetLocalImageEndpoint)?.({})).toBe('http://127.0.0.1:7860');
  });
});
