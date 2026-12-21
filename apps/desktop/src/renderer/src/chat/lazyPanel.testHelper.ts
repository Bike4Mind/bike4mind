import { act as reactAct } from 'react';
import { panelLoadsPending, panelLoadsSettled } from './lazyPanel';

/**
 * Waits for every lazy panel chunk a test has triggered, and for the renders they unblock. Loops
 * because a loaded panel can mount another lazy one (Studio mounts its productions and library).
 */
export async function settleLazyPanels(): Promise<void> {
  for (let round = 0; round < 10 && panelLoadsPending(); round++) {
    await reactAct(async () => {
      await panelLoadsSettled();
    });
  }
}

/**
 * React's act, except that awaiting it also waits for the lazy panels the step opened, so a test
 * can query a panel right after the click that shows it. A sync act that is not awaited is unchanged.
 */
export const act = ((callback: () => unknown) => {
  const done = reactAct(callback as () => void);
  return {
    then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
      return Promise.resolve(done)
        .then(async value => {
          await settleLazyPanels();
          return value;
        })
        .then(onFulfilled, onRejected);
    },
  };
}) as typeof reactAct;
