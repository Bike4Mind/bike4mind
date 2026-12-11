import { describe, expectTypeOf, it } from 'vitest';
import type { IMessageDataToClient, MessageDataToClientWith } from '../index';

interface ITypetestExtensionAction {
  action: 'typetest_extension_action';
  payload: { count: number };
}

// Augments the package barrel, which is what `declare module '@bike4mind/common'` resolves to.
declare module '../index' {
  interface ServerToClientActionExtensions {
    typetest_extension_action: ITypetestExtensionAction;
  }
}

describe('ServerToClientActionExtensions extension point', () => {
  it('admits an action added through declaration merging', () => {
    expectTypeOf<ITypetestExtensionAction>().toExtend<IMessageDataToClient>();
    expectTypeOf<'typetest_extension_action'>().toExtend<IMessageDataToClient['action']>();
    expectTypeOf<
      Extract<IMessageDataToClient, { action: 'typetest_extension_action' }>
    >().toEqualTypeOf<ITypetestExtensionAction>();
  });

  it('keeps the core actions and still rejects an unregistered one', () => {
    expectTypeOf<'reconnect_result'>().toExtend<IMessageDataToClient['action']>();
    expectTypeOf<'typetest_unregistered_action'>().not.toExtend<IMessageDataToClient['action']>();
  });

  it('drops an extension that reuses a core action name or does not carry its own key', () => {
    type Clashing = MessageDataToClientWith<{ reconnect_result: { action: 'reconnect_result'; typetest: true } }>;
    expectTypeOf<{ action: 'reconnect_result'; typetest: true }>().not.toExtend<Clashing>();

    type Mislabelled = MessageDataToClientWith<{ typetest_a: { action: 'typetest_b' } }>;
    expectTypeOf<'typetest_b'>().not.toExtend<Mislabelled['action']>();
  });

  it('drops an index-signature extension, which would admit any action name', () => {
    type Indexed = MessageDataToClientWith<{ [action: string]: { action: string; typetest: true } }>;
    expectTypeOf<{ action: 'reconnect_result'; typetest: true }>().not.toExtend<Indexed>();
    expectTypeOf<'typetest_any_action'>().not.toExtend<Indexed['action']>();

    type Patterned = MessageDataToClientWith<{ [action: `typetest_${string}`]: { action: `typetest_${string}` } }>;
    expectTypeOf<'typetest_any_action'>().not.toExtend<Patterned['action']>();
  });
});
