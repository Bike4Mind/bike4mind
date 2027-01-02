import defaultWrapper from '@opennextjs/aws/overrides/wrappers/aws-lambda.js';
import { withRequestBudget } from '../server/requestBudget/requestBudget.mjs';

export function wrapRequestBudget(delegate) {
  return {
    ...delegate,
    wrapper: async (...factoryArgs) => {
      const handler = await delegate.wrapper(...factoryArgs);
      return (event, context, ...args) => withRequestBudget(context, () => handler(event, context, ...args));
    },
  };
}

export default wrapRequestBudget(defaultWrapper);
