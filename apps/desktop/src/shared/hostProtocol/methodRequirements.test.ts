import { describe, expect, it } from 'vitest';
import { attachmentMethods } from './attachments';
import { backgroundMethods } from './background';
import { clientFocusMethods } from './clientRequests';
import { folderMethods } from './folders';
import { hostMethodRequirements, hostServesMethod } from './methodRequirements';
import { historyMethods } from './history';
import { loopMethods } from './loops';
import { sessionActionsMethods } from './sessionActions';
import { sessionSettingsMethods, turnRevisionMethods } from './sessionSettings';
import { skillsMethods } from './skills';
import { turnCursorMethods } from './turnCursor';
import { usageMethods } from './usage';
import { KNOWN_HOST_CAPABILITIES } from './version';

describe('hostMethodRequirements', () => {
  it('gates every method added since 1.4 behind a capability the protocol knows', () => {
    expect(Object.keys(hostMethodRequirements).sort()).toEqual(
      Object.keys({
        ...attachmentMethods,
        ...sessionSettingsMethods,
        ...turnRevisionMethods,
        ...clientFocusMethods,
        ...turnCursorMethods,
        ...usageMethods,
        ...sessionActionsMethods,
        ...skillsMethods,
        ...folderMethods,
        ...historyMethods,
        ...backgroundMethods,
        ...loopMethods,
      }).sort()
    );
    for (const { capability } of Object.values(hostMethodRequirements)) {
      expect(KNOWN_HOST_CAPABILITIES).toContain(capability);
    }
  });

  it('serves a method only with its capability and at its minor', () => {
    const capabilities = ['attachments'];
    expect(hostServesMethod('attachment/uploadBegin', { capabilities, agreedMinor: 4 })).toBe(true);
    expect(hostServesMethod('attachment/uploadBegin', { capabilities, agreedMinor: 3 })).toBe(false);
    expect(hostServesMethod('turn/edit', { capabilities, agreedMinor: 4 })).toBe(false);
    expect(hostServesMethod('attachment/uploadBeginTruncated', { capabilities, agreedMinor: 4 })).toBe(false);
    expect(hostServesMethod('attachment/uploadBeginTruncated', { capabilities, agreedMinor: 5 })).toBe(true);
    expect(hostServesMethod('client/focus', { capabilities: ['clientRequests'], agreedMinor: 5 })).toBe(false);
    expect(hostServesMethod('client/focus', { capabilities: ['clientRequests'], agreedMinor: 6 })).toBe(true);
    expect(hostServesMethod('skills/list', { capabilities: ['skills'], agreedMinor: 6 })).toBe(true);
    expect(hostServesMethod('skills/setProjectTrusted', { capabilities: ['skills'], agreedMinor: 5 })).toBe(false);
    expect(hostServesMethod('skills/list', { capabilities: [], agreedMinor: 6 })).toBe(false);
    expect(hostServesMethod('fs/createDirectory', { capabilities: ['folderCreate'], agreedMinor: 6 })).toBe(true);
    expect(hostServesMethod('fs/createDirectory', { capabilities: ['skills'], agreedMinor: 6 })).toBe(false);
  });
});
