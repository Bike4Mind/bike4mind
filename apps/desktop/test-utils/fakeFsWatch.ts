import type { FSWatcher, PathLike, WatchListener as FsWatchListener } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, resolve, sep } from 'node:path';

// The real module, not the one a test mocks `node:fs` with: this helper is what that mock returns.
const { statSync } = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');

type WatchListener = FsWatchListener<string>;
type FakeWatcher = { folder: string; inode: number; recursive: boolean; listener: WatchListener; closed: boolean };

/**
 * A stand-in for `fs.watch` whose events a test delivers by hand, right after it makes the change.
 *
 * Real watchers have no ready signal and drop events unpredictably under CPU load (FSEvents on
 * macOS stalls while a full suite runs), so a test that waits for one is a coin flip. Delivering the
 * event itself leaves the code under test the only variable. Like a real watcher, an event reaches
 * only a watch that is still open and whose folder is the inode now on disk, so code that fails to
 * re-arm after its folder was replaced still fails its test.
 *
 * Wire it in with `vi.mock('node:fs', async importOriginal => ({ ...(await importOriginal()), watch: fakeFsWatch.watch }))`
 * (import it inside the factory), and `fakeFsWatch.reset()` in beforeEach.
 */
function createFakeFsWatch() {
  let watchers: FakeWatcher[] = [];

  const watch = (
    path: PathLike,
    optionsOrListener?: { recursive?: boolean } | WatchListener,
    maybeListener?: WatchListener
  ): FSWatcher => {
    const options = typeof optionsOrListener === 'object' ? optionsOrListener : {};
    const listener = typeof optionsOrListener === 'function' ? optionsOrListener : maybeListener;
    // statSync throws ENOENT for a missing folder, as fs.watch does.
    const folder = resolve(String(path));
    const fake: FakeWatcher = {
      folder,
      inode: statSync(folder).ino,
      recursive: options.recursive === true,
      listener: listener ?? (() => undefined),
      closed: false,
    };
    watchers.push(fake);
    return {
      close: () => {
        fake.closed = true;
      },
      on: () => undefined,
      ref: () => undefined,
      unref: () => undefined,
    } as unknown as FSWatcher;
  };

  const isCurrent = (fake: FakeWatcher): boolean => {
    try {
      return statSync(fake.folder).ino === fake.inode;
    } catch {
      return false;
    }
  };

  /** Tell every live watcher that `paths` changed: direct children for a plain watch, any depth for a recursive one. */
  const emitChange = (...paths: string[]): void => {
    for (const changed of paths.map(path => resolve(path))) {
      for (const fake of watchers) {
        if (fake.closed || changed === fake.folder) continue;
        const name = relative(fake.folder, changed);
        if (name.startsWith('..') || (!fake.recursive && name.includes(sep))) continue;
        if (isCurrent(fake)) fake.listener('rename', name);
      }
    }
  };

  const reset = (): void => {
    watchers = [];
  };

  return { watch, emitChange, reset, openWatchCount: () => watchers.filter(fake => !fake.closed).length };
}

export const fakeFsWatch = createFakeFsWatch();
