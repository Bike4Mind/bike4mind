import { PUBLISH_REACT_DEP_SCRIPTS } from '@bike4mind/common';

/**
 * Dependencies whose PUBLISH story exists. `react` is the base runtime (react-dom + prop-types
 * load alongside it); the optional deps (recharts, lucide-react, d3, lodash, mathjs, papaparse,
 * xlsx) are the self-hosted + blessed UMDs in PUBLISH_REACT_DEP_SCRIPTS. Importing anything else
 * fails with UnsupportedReactDependencyError so the publish is rejected cleanly rather than
 * producing a broken page.
 */
export const PUBLISH_SUPPORTED_DEPENDENCIES: readonly string[] = ['react', ...Object.keys(PUBLISH_REACT_DEP_SCRIPTS)];

/** Thrown when the artifact imports a dependency that is not yet publishable. */
export class UnsupportedReactDependencyError extends Error {
  readonly dependency: string;
  constructor(dependency: string) {
    super(
      `Dependency "${dependency}" is not publishable yet. Supported for publish: ${PUBLISH_SUPPORTED_DEPENDENCIES.join(
        ', '
      )}.`
    );
    this.name = 'UnsupportedReactDependencyError';
    this.dependency = dependency;
  }
}

/** Thrown when a relative import cannot be resolved, there is no default export, or a transpile fails. */
export class ReactArtifactTranspileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReactArtifactTranspileError';
  }
}
