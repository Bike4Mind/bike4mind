import { beforeEach, describe, expect, it } from 'vitest';
import { configureSecretsAtRest } from '@bike4mind/utils/security';
import { encryptToken } from '../../security/tokenEncryption';
import { openSlackCode, sealSlackCode } from './desktopLinkCode';

describe('the sealed Slack code', () => {
  beforeEach(() => configureSecretsAtRest('a'.repeat(64)));

  it('opens for the flow it was sealed for, and no other', () => {
    const sealed = sealSlackCode('code-1', 'flow-1');
    expect(openSlackCode(sealed, 'flow-1')).toBe('code-1');
    expect(openSlackCode(sealed, 'flow-2')).toBeNull();
  });

  it('opens nothing that is not bound to a flow', () => {
    expect(openSlackCode('code-1', 'flow-1')).toBeNull();
    expect(openSlackCode(encryptToken('code-1')!, 'flow-1')).toBeNull();
  });
});
