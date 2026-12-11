import { describe, expect, it } from 'vitest';
import { MessageDataToClient } from './actions';

// ServerToClientActionExtensions widens the IMessageDataToClient type only; the runtime schema stays core-only.
describe('MessageDataToClient runtime schema', () => {
  it('does not accept an action name it does not define', () => {
    expect(MessageDataToClient.safeParse({ action: 'typetest_extension_action' }).success).toBe(false);
  });
});
