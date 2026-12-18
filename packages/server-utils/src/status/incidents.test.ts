import { describe, expect, it } from 'vitest';
import { PUBLIC_INCIDENT_ID_PATTERN, PUBLIC_UPDATE_ID_PATTERN } from '@bike4mind/common/status';
import { mintPublicIncidentId, mintUpdateId, SYSTEM_AUTHOR_ID } from './incidents';

describe('minted ids', () => {
  it('mints incident ids the public pattern accepts, without a prefix or a time component', () => {
    const ids = new Set(Array.from({ length: 200 }, () => mintPublicIncidentId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(PUBLIC_INCIDENT_ID_PATTERN);
  });

  it('mints update ids the public pattern accepts', () => {
    const ids = new Set(Array.from({ length: 200 }, () => mintUpdateId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(PUBLIC_UPDATE_ID_PATTERN);
  });

  it('names the system author', () => {
    expect(SYSTEM_AUTHOR_ID).toBe('system');
  });
});
