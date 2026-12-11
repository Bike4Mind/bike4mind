import { access, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isWithin, physicalTarget } from '../tools/paths';
import { protectionFor } from '../tools/sandbox';
import { containerDirectory } from './git';

/** The folder of the user's Claude config folder that holds every project's memory; the protected-places table must list it. */
export const MEMORY_PROJECTS_FOLDER = 'projects';

/** The index, loaded into every session; one line per memory and never a memory's contents. */
export const MEMORY_INDEX_FILE = 'MEMORY.md';

/**
 * Ceiling on one memory file. A memory is one fact, so this is far above anything legitimate -
 * it is here to stop a runaway write filling the folder the index has to stay small for.
 */
export const MAX_MEMORY_BYTES = 20_000;

/**
 * A memory's name, which is also its file name and how every other memory links to it.
 *
 * Lowercase letters, digits and single hyphens, and nothing else: no separator, no dot, no
 * extension. The pattern is the first half of the containment argument in `resolveMemoryPath` -
 * `..`, `a/b`, `/etc/passwd` and `.ssh` all fail it before any path is built.
 */
const MEMORY_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface MemoryStore {
  /** <userInstructionsRoot>/projects/<slug>/memory, the one folder a memory may live in. */
  directory: string;
  userInstructionsRoot: string;
}

/**
 * The project's absolute path with every character other than an ASCII letter or digit turned
 * into a hyphen, leading separator included: /Users/someone/code/my.app becomes
 * -Users-someone-code-my-app. Claude Code's own scheme, matched so both read and write one store.
 * Not matched over 200 characters: Claude Code cuts there and appends a hash, so long paths still
 * get separate stores.
 */
export function projectSlug(directory: string): string {
  return resolve(directory).replace(/[^a-zA-Z0-9]/g, '-');
}

/** The slug before it matched Claude Code: only separators became hyphens. */
function legacyProjectSlug(directory: string): string {
  return resolve(directory).replace(/[\\/]/g, '-');
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  );
}

/**
 * Moves into `current` every memory of `legacy` that `current` has no file of the same name for,
 * with its pointer line from the legacy index. A name both stores hold keeps current's copy and
 * leaves legacy's where it is; once nothing else is left in it, the legacy folder is removed.
 */
async function mergeLegacyStore(legacy: string, current: string): Promise<void> {
  const [legacyEntries, currentEntries] = await Promise.all([
    readdir(legacy, { withFileTypes: true }),
    readdir(current),
  ]);
  const taken = new Set(currentEntries);
  const memories = legacyEntries.filter(
    entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== MEMORY_INDEX_FILE
  );
  const moved: string[] = [];
  for (const { name } of memories) {
    if (taken.has(name)) continue;
    await rename(join(legacy, name), join(current, name));
    moved.push(name);
  }

  // Lines are picked by what is on disk, not by this run's moves, so a run cut short after a move
  // (failed write, quit, parallel caller) is finished by the next one before the legacy index goes.
  const legacyIndex = await readFile(join(legacy, MEMORY_INDEX_FILE), 'utf8').catch(() => '');
  const indexPath = join(current, MEMORY_INDEX_FILE);
  const index = (await readFile(indexPath, 'utf8').catch(() => '')).replace(/\s+$/, '');
  const unindexed = [...taken, ...moved].filter(name => name !== MEMORY_INDEX_FILE && !index.includes(`(${name})`));
  const pointers = legacyIndex.split('\n').filter(line => unindexed.some(name => line.includes(`(${name})`)));
  if (pointers.length > 0) {
    await writeFile(indexPath, `${[index, ...pointers].filter(Boolean).join('\n')}\n`);
  }

  const leftBehind = legacyEntries.filter(entry => entry.name !== MEMORY_INDEX_FILE && !moved.includes(entry.name));
  if (leftBehind.length > 0) return;
  await rm(join(legacy, MEMORY_INDEX_FILE), { force: true });
  await rmdir(legacy);
  await rmdir(dirname(legacy)).catch(() => undefined); // only if empty: the slug folder may hold more
}

/**
 * A store saved under the legacy slug (a path with a dot, underscore or space in it) moves to the
 * current one. If the current one already exists (Claude Code wrote there first) the two are
 * merged instead. Any failure leaves the legacy files where they are, so no memory is lost.
 */
async function migrateLegacyStore(projects: string, container: string): Promise<string> {
  const current = join(projects, projectSlug(container), 'memory');
  const legacy = join(projects, legacyProjectSlug(container), 'memory');
  if (legacy === current || !(await exists(legacy))) return current;
  if (await exists(current)) {
    await mergeLegacyStore(legacy, current).catch(() => undefined);
    return current;
  }
  try {
    await mkdir(dirname(current), { recursive: true });
    await rename(legacy, current);
    return current;
  } catch {
    // Two projects in one repo share this store, so a parallel caller may have moved it already.
    return (await exists(current)) ? current : legacy;
  }
}

/**
 * Where this project's memories live.
 *
 * Keyed on the CONTAINER, not the directory the session happens to be working in: in the
 * bare-repo layout every branch is its own folder, and a memory recorded while working on one
 * branch is still true on the next. One project, one set of memories.
 */
export async function resolveMemoryStore(projectDirectory: string, userInstructionsRoot: string): Promise<MemoryStore> {
  const container = await containerDirectory(projectDirectory).catch(() => projectDirectory);
  return {
    directory: await migrateLegacyStore(join(userInstructionsRoot, MEMORY_PROJECTS_FOLDER), container),
    userInstructionsRoot,
  };
}

/**
 * One store per project per process. `containerDirectory` shells out to git, and the answer
 * cannot change while the app is running - a project directory does not move under itself.
 */
const stores = new Map<string, Promise<MemoryStore>>();

export function memoryStoreFor(projectDirectory: string, userInstructionsRoot: string): Promise<MemoryStore> {
  const key = `${projectDirectory}\u0000${userInstructionsRoot}`;
  let held = stores.get(key);
  if (!held) {
    held = resolveMemoryStore(projectDirectory, userInstructionsRoot);
    stores.set(key, held);
  }
  return held;
}

export function assertMemoryName(name: string): string {
  if (!MEMORY_NAME.test(name)) {
    throw new Error(
      `"${name}" is not a memory name. Use lowercase letters, digits and hyphens only ` +
        '(for example local-dev-server-port), with no path, no dot and no .md extension.'
    );
  }
  return name;
}

/**
 * A memory file's path, proven to point at a memory.
 *
 * This is the part that has to hold. Nothing here is covered by the file tools' granted-roots
 * check - the memory folder is deliberately outside every root the user shared, which is why
 * recall needs a tool of its own - and the model chooses both the name and the bytes. So the
 * name is a slug before it is a path, the result is judged after symlinks are collapsed (a
 * link dropped inside the folder would otherwise aim an approved write at anything on the
 * disk), and the credential stores are refused whatever the link says.
 */
export async function resolveMemoryPath(store: MemoryStore, name: string): Promise<string> {
  const lexical = join(store.directory, `${assertMemoryName(name)}.md`);

  const [real, root] = await Promise.all([physicalTarget(lexical), physicalTarget(store.directory)]);

  if (!isWithin(root, real)) throw new Error(`Refused: ${name} does not resolve inside the memory folder.`);
  if (protectionFor([lexical, real], 'read')) {
    throw new Error(`Refused: ${name} resolves into a protected location.`);
  }

  // The lexical spelling is what gets written: `real` may be a symlink's target, and writing
  // there would quietly redirect the change the user approved. Safe only because the target was
  // just proven to be inside the memory folder too.
  return lexical;
}

export function memoryIndexPath(store: MemoryStore): string {
  return join(store.directory, MEMORY_INDEX_FILE);
}

export async function readMemoryIndex(store: MemoryStore): Promise<string> {
  return readFile(memoryIndexPath(store), 'utf8').catch(() => '');
}

/** A frontmatter scalar, read without a YAML parser: the block is four fixed keys. */
export function frontmatterValue(text: string, key: string): string | undefined {
  if (!text.startsWith('---\n')) return undefined;
  const end = text.indexOf('\n---', 3);
  const block = end === -1 ? text : text.slice(0, end);
  const match = new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(block);
  return match?.[1].trim() || undefined;
}

/** "local-dev-server-port" -> "Local dev server port", for a pointer given no title of its own. */
function titleFromName(name: string): string {
  const words = name.split('-').join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function pointerFor(name: string, title: string | undefined, hook: string | undefined): string {
  const link = `- [${title?.trim() || titleFromName(name)}](${name}.md)`;
  return hook?.trim() ? `${link} - ${hook.trim().replace(/\s+/g, ' ')}` : link;
}

/** A pointer is identified by what it links to, so retitling a memory still replaces its line. */
function pointsAt(line: string, name: string): boolean {
  return line.includes(`(${name}.md)`);
}

/**
 * The index with `name`'s pointer set to `pointer`, or removed when it is null.
 *
 * Tolerant in both directions, because the index and the folder are two files and either can
 * be the one that is behind: a name with no line yet gains one, a name with several keeps one,
 * and removing a pointer that was never there is not an error. A memory whose pointer is
 * missing is still a memory - it is read by name, not through this file.
 */
export function updateIndex(index: string, name: string, pointer: string | null): string {
  const kept = index.split('\n').filter(line => !pointsAt(line, name));
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  if (pointer !== null) kept.push(pointer);
  return kept.length === 0 ? '' : `${kept.join('\n')}\n`;
}

/** A memory file and its index line, as one change. `after` null is a deletion. */
export interface MemoryPlan {
  name: string;
  path: string;
  indexPath: string;
  /** null when the file does not exist yet. */
  before: string | null;
  after: string | null;
  indexBefore: string;
  indexAfter: string;
}

async function readIfPresent(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch(() => null);
}

export async function planMemoryWrite(
  store: MemoryStore,
  options: { name: string; content: string; title?: string; hook?: string }
): Promise<MemoryPlan> {
  const path = await resolveMemoryPath(store, options.name);
  const after = options.content.endsWith('\n') ? options.content : `${options.content}\n`;
  if (Buffer.byteLength(after, 'utf8') > MAX_MEMORY_BYTES) {
    throw new Error(`A memory may be at most ${MAX_MEMORY_BYTES} bytes. Keep it to the one fact it records.`);
  }

  const indexBefore = await readMemoryIndex(store);
  const hook = options.hook ?? frontmatterValue(after, 'description');
  return {
    name: options.name,
    path,
    indexPath: memoryIndexPath(store),
    before: await readIfPresent(path),
    after,
    indexBefore,
    indexAfter: updateIndex(indexBefore, options.name, pointerFor(options.name, options.title, hook)),
  };
}

export async function planMemoryDelete(store: MemoryStore, name: string): Promise<MemoryPlan> {
  const path = await resolveMemoryPath(store, name);
  const before = await readIfPresent(path);
  const indexBefore = await readMemoryIndex(store);
  if (before === null && !indexBefore.split('\n').some(line => pointsAt(line, name))) {
    throw new Error(`There is no memory named "${name}", and nothing in ${MEMORY_INDEX_FILE} points at one.`);
  }
  return {
    name,
    path,
    indexPath: memoryIndexPath(store),
    before,
    after: null,
    indexBefore,
    indexAfter: updateIndex(indexBefore, name, null),
  };
}

/**
 * Apply a plan, leaving neither half applied if either fails.
 *
 * The drift this exists to prevent is a file with no pointer, or a pointer to a file that is
 * gone: the index is what every session reads, so an index that disagrees with the folder is
 * how the model comes to believe in a memory nobody wrote. The file moves first because it is
 * the half that can be put back exactly - its previous bytes are in the plan.
 */
export async function applyMemoryPlan(plan: MemoryPlan): Promise<void> {
  await mkdir(dirname(plan.path), { recursive: true });
  if (plan.after === null) await rm(plan.path, { force: true });
  else await writeFile(plan.path, plan.after, 'utf8');

  try {
    await writeFile(plan.indexPath, plan.indexAfter, 'utf8');
  } catch (error) {
    if (plan.before === null) await rm(plan.path, { force: true }).catch(() => undefined);
    else await writeFile(plan.path, plan.before, 'utf8').catch(() => undefined);
    throw error;
  }
}
