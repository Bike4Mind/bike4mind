import type { ModelSource } from './modelSources';

/**
 * The one place a build adds model sources to the composer picker, or wraps the built-in ones
 * (relabel, reorder). Keep build-specific sources in their own files and list them here, so
 * nothing else in the picker has to change. Called once, at module load.
 */
export function extendModelSources(builtIn: readonly ModelSource[]): readonly ModelSource[] {
  return builtIn;
}
