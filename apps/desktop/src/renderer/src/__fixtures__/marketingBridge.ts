import type { MarketingApi, MarketingState } from '@shared/marketing';

const OFF_STATE: MarketingState = { experimentEnabled: false, products: [], activeRun: null };
const OFF_MESSAGE = 'Product marketing is off.';

/**
 * `window.b4m.marketing` with the experiment off, as main answers before anyone opts in. For a
 * test whose screen reads the marketing switch (Settings) but is not about marketing.
 */
export function marketingBridgeOff(): MarketingApi {
  const refused = async () => ({ ok: false as const, message: OFF_MESSAGE });
  const thrown = async (): Promise<never> => {
    throw new Error(OFF_MESSAGE);
  };
  return {
    state: async () => OFF_STATE,
    setExperimentEnabled: async ({ enabled }) => ({ ...OFF_STATE, experimentEnabled: enabled }),
    setProductEnabled: thrown,
    startSetup: thrown,
    commandsFor: thrown,
    approveCommands: thrown,
    openBrandFile: refused,
    makePosts: refused,
    redo: refused,
    decide: refused,
    onState: () => () => undefined,
  };
}
