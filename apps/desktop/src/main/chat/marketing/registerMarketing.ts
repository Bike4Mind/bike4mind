import type { IpcMain } from 'electron';
import type { z } from 'zod';
import { IPC_CHANNELS } from '@shared/ipc';
import {
  marketingApproveCommandsSchema,
  marketingDecisionSchema,
  marketingMakePostsSchema,
  marketingProductRefSchema,
  marketingRedoSchema,
  marketingSetEnabledSchema,
  marketingSetProductSchema,
  type MarketingResult,
} from '@shared/marketing';
import { MARKETING_OFF_MESSAGE, type MarketingRunner } from './MarketingRunner';
import type { MarketingStore } from './MarketingStore';

export type MarketingIpcRunner = Pick<
  MarketingRunner,
  | 'state'
  | 'start'
  | 'stop'
  | 'setProductEnabled'
  | 'startSetup'
  | 'commandsFor'
  | 'approveCommands'
  | 'openBrandFile'
  | 'makePosts'
  | 'redo'
  | 'decide'
>;

/**
 * The product marketing IPC. Every request is parsed with its shared schema. While the experiment
 * is off only `state` and `set-experiment` act: a handler that answers a MarketingResult says so
 * as `{ ok: false }`, the others reject with the same message. Turning the experiment off stops
 * the runner (its timers, and any run in flight).
 */
export function registerMarketing(deps: {
  ipc: Pick<IpcMain, 'handle'>;
  runner: MarketingIpcRunner;
  store: Pick<MarketingStore, 'current' | 'setExperiment'>;
}): void {
  const { ipc, runner, store } = deps;
  const on = () => store.current().experimentEnabled;

  function result<Schema extends z.ZodType, Value>(
    channel: string,
    schema: Schema,
    act: (request: z.infer<Schema>) => Promise<MarketingResult<Value>>
  ): void {
    ipc.handle(channel, async (_event, raw: unknown) => {
      const request = schema.parse(raw);
      return on() ? act(request) : { ok: false, message: MARKETING_OFF_MESSAGE };
    });
  }

  function value<Schema extends z.ZodType, Value>(
    channel: string,
    schema: Schema,
    act: (request: z.infer<Schema>) => Promise<Value>
  ): void {
    ipc.handle(channel, async (_event, raw: unknown) => {
      const request = schema.parse(raw);
      if (!on()) throw new Error(MARKETING_OFF_MESSAGE);
      return act(request);
    });
  }

  ipc.handle(IPC_CHANNELS.marketingState, () => runner.state());
  ipc.handle(IPC_CHANNELS.marketingSetExperiment, async (_event, raw: unknown) => {
    const { enabled } = marketingSetEnabledSchema.parse(raw);
    await store.setExperiment(enabled);
    if (enabled) await runner.start();
    else await runner.stop();
    return runner.state();
  });

  value(IPC_CHANNELS.marketingSetProduct, marketingSetProductSchema, request =>
    runner.setProductEnabled(request.productId, request.enabled)
  );
  value(IPC_CHANNELS.marketingStartSetup, marketingProductRefSchema, request => runner.startSetup(request.productId));
  value(IPC_CHANNELS.marketingCommands, marketingProductRefSchema, request => runner.commandsFor(request.productId));
  value(IPC_CHANNELS.marketingApproveCommands, marketingApproveCommandsSchema, request =>
    runner.approveCommands(request.productId, request.hash)
  );
  result(IPC_CHANNELS.marketingOpenBrandFile, marketingProductRefSchema, request =>
    runner.openBrandFile(request.productId)
  );
  result(IPC_CHANNELS.marketingMakePosts, marketingMakePostsSchema, request =>
    runner.makePosts(request.productId, request.note)
  );
  result(IPC_CHANNELS.marketingRedo, marketingRedoSchema, request => runner.redo(request.productionId, request.note));
  result(IPC_CHANNELS.marketingDecide, marketingDecisionSchema, request =>
    runner.decide(request.productionId, request.decision, request.note)
  );
}
