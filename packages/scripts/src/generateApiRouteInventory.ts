/**
 * Writes docs/api-route-inventory.md from the route files on disk. Analysis lives in
 * apiRouteInventory.ts and the document is assembled in apiRouteInventoryDocument.ts; this file only
 * writes the result. CI fails when the committed file differs from a fresh run (see
 * apiRouteInventoryDocument.test.ts). Route counts are printed here rather than written to the file,
 * since a total in the file would make every pair of route-adding branches conflict.
 *
 *   pnpm --filter @bike4mind/scripts api-routes:inventory
 *   pnpm --filter @bike4mind/scripts api-routes:inventory --include-overlays --out /tmp/routes.md
 *
 * Overlay routes (b4mContributions.apiRouteStubs of the packages/premium/* checkouts) are opt-in and
 * may only be written outside the repo: this repo is public and the overlays are not. They are listed
 * by path only; following each stub into its overlay package is not implemented.
 */
import { realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isInsideRepo } from './apiRouteInventory';
import { buildApiRouteInventory, DEFAULT_OUTPUT } from './apiRouteInventoryDocument';
import { ROOT } from './apiRouteSources';

function main(): void {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: DEFAULT_OUTPUT },
      'include-overlays': { type: 'boolean', default: false },
    },
  });
  // pnpm --filter runs scripts from the package dir; INIT_CWD is where the user typed the command.
  const output =
    values.out === DEFAULT_OUTPUT
      ? path.join(ROOT, DEFAULT_OUTPUT)
      : path.resolve(process.env.INIT_CWD ?? process.cwd(), values.out);
  if (
    values['include-overlays'] &&
    isInsideRepo(path.join(realpathSync(path.dirname(output)), path.basename(output)), realpathSync(ROOT))
  ) {
    throw new Error('--include-overlays lists private overlay routes; pass an --out path outside this public repo');
  }

  const { markdown, summary } = buildApiRouteInventory(values['include-overlays']);
  writeFileSync(output, markdown);
  console.log(`Wrote ${path.relative(ROOT, output) || output}\n\n${summary}`);
}

main();
