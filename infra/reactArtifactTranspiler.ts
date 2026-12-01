import { DEFAULT_LAMBDA_ENVIRONMENT } from './constants';

// Transpiles React artifacts at publish time so @babel/standalone stays out of the Next server
// function (apps/client/scripts/pruneServerTrace.mjs drops it there). Pure computation over the
// payload: no `vpc`, no `link`, no secrets. The web server invokes it synchronously
// (RequestResponse) through the lambdaFunctionNames Linkable, so there is no async leg to dead-letter.
export const reactArtifactTranspiler = new sst.aws.Function('reactArtifactTranspiler', {
  handler: 'apps/workers/src/publish/reactArtifactTranspiler.handler',
  runtime: 'nodejs24.x',
  timeout: '30 seconds',
  memory: '1024 MB',
  environment: { ...DEFAULT_LAMBDA_ENVIRONMENT },
});
