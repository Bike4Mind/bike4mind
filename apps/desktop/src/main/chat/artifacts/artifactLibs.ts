import { PUBLISH_REACT_DEP_SCRIPTS, REACT_BLESSED_SCRIPT_PATHS } from '@bike4mind/common';

/** Desktop's own pinned copy (apps/desktop/vendor/artifact-libs); published bundles do not load it. */
export const TAILWIND_SCRIPT_PATH = '/static/lib/tailwind@3.x.js';

/** The scripts a compiled artifact may name, from the same constants the bundler writes them from. */
export const SHARED_LIB_PATHS: readonly string[] = [
  ...REACT_BLESSED_SCRIPT_PATHS,
  ...Object.values(PUBLISH_REACT_DEP_SCRIPTS).map(script => script.path),
];

const LIB_PATHS = new Set([...SHARED_LIB_PATHS, TAILWIND_SCRIPT_PATH]);

/** Where the build puts the files, beside the main bundle. */
export const ARTIFACT_LIB_DIR = 'artifact-libs';

/** The file a request path names, or null for any path that is not exactly one of the fixed libs. */
export function artifactLibFile(pathname: string): string | null {
  return LIB_PATHS.has(pathname) ? pathname.slice(pathname.lastIndexOf('/') + 1) : null;
}
