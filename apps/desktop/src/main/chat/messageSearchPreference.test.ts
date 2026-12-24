import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMessageSearchPreference, parseMessageSearchPreference } from './messageSearchPreference';

describe('message search preference file', () => {
  it('keeps an unset choice unset, so a later default still applies', async () => {
    expect(parseMessageSearchPreference(undefined)).toEqual({});
    expect(parseMessageSearchPreference({ messageSearch: 'yes', nudgeDismissed: 1 })).toEqual({});
    const directory = await mkdtemp(join(tmpdir(), 'b4m-message-search-'));
    const preference = createMessageSearchPreference(directory);
    await preference.load();
    await preference.update({ nudgeDismissed: true });
    const stored: unknown = JSON.parse(await readFile(join(directory, 'message-search.json'), 'utf8'));
    expect(stored).toEqual({ nudgeDismissed: true });
    await preference.update({ messageSearch: false });
    expect(preference.current()).toEqual({ messageSearch: false, nudgeDismissed: true });
  });
});
