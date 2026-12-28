import { opendir } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { git } from '../project/git';
import { FolderReader, gitignoreMatcher, isScannablePath } from './projectScan';

/**
 * Lets the director study a linked project folder: list, search and read its text files, and find its art. Every path
 * must be in the listing (git's own, so nested ignore files count) and then pass projectScan's FolderReader, which
 * keeps reads inside the real folder and off secrets and build output. What is returned goes to the director's model.
 */

/** Characters of one page of a file. */
export const READ_MAX_CHARS = 12_000;
const LINE_MAX_CHARS = 1_000;
const WALK_MAX_FILES = 20_000;
const LIST_DEFAULT = 150;
const FOLDERS_MAX = 40;
const ART_MEASURED_MAX = 400;
const ART_DEFAULT = 80;
const SEARCH_FILES_MAX = 6_000;
const SEARCH_DEFAULT = 40;
const SNIPPET_MAX_CHARS = 200;
const BATCH = 32;

const ART_FILE = /\.(png|jpe?g|webp|svg)$/i;
const TEXT_FILE =
  /\.(md|mdx|txt|html?|css|scss|less|jsx?|tsx?|mjs|cjs|vue|svelte|astro|json|ya?ml|toml|py|rb|go|rs|swift|kt|java|php|dart|ex|exs|erb|hbs)$/i;

export interface ArtItem {
  /** Folder-relative, with forward slashes. */
  path: string;
  width: number;
  height: number;
}

export interface ProjectDiscovery {
  readonly root: string;
  list(options?: { query?: string; limit?: number }): Promise<{
    files: string[];
    total: number;
    /** The folders holding the matches, fullest first. */
    folders: { path: string; files: number }[];
  }>;
  search(options: { text: string; query?: string; limit?: number }): Promise<{
    matches: { path: string; line: number; text: string }[];
    /** False when some matching files were not searched. */
    complete: boolean;
  }>;
  read(path: string, startLine?: number): Promise<{ text: string; lines: number; nextLine?: number }>;
  art(options?: { query?: string; limit?: number }): Promise<{ items: ArtItem[]; total: number }>;
  /** The real path of a listed file that may be read, or null. */
  locate(path: string): Promise<string | null>;
}

const REMOVED = '[removed]';
const KEY_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----/g;
const KEY_END = /-----END [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----/g;
const SECRET_NAME = '(?:api[_-]?key|secret|token|passw(?:or)?d|bearer|authorization|private[_-]?key)';
const QUOTED_SECRET = new RegExp(`(${SECRET_NAME}[\\w-]{0,40}['"]?\\s{0,10}[:=]\\s{0,10}['"\`])[^\\s'"\`]{6,}`, 'gi');
const BARE_SECRET = new RegExp(
  `(${SECRET_NAME}[\\w-]{0,40}\\s{0,10}[:=]\\s{0,10})(?=[A-Za-z_+/=-]{0,200}\\d)[A-Za-z0-9_+/=-]{12,}`,
  'gi'
);
const KNOWN_TOKEN =
  /\b(?:sk-[\w-]{12,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[a-z]-[\w-]{10,}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16})/g;
const LONG_RUN = /[A-Za-z0-9_+=-]{32,}/g;
const URL_LOGIN = /\b([a-z][\w+.-]{0,30}:\/\/)[^\s/@:'"]{0,200}:[^\s/@'"]{1,200}@/gi;
// `icon@2x.png` is a file name, not an address.
const EMAIL = /[\w.+-]{1,64}@(?!\dx\.)[\w.-]{1,190}\.[a-z]{2,24}\b/gi;

const looksRandom = (run: string): boolean =>
  /^[0-9a-f]+$/i.test(run) ? /\d/.test(run) : /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);

/** A private key block becomes its own line breaks, so line numbers hold; an unclosed one runs to the end. */
function withoutKeyBlocks(text: string): string {
  let out = '';
  let from = 0;
  KEY_BEGIN.lastIndex = 0;
  for (let begin = KEY_BEGIN.exec(text); begin; begin = KEY_BEGIN.exec(text)) {
    KEY_END.lastIndex = KEY_BEGIN.lastIndex;
    const end = KEY_END.exec(text) ? KEY_END.lastIndex : text.length;
    out += text.slice(from, begin.index) + REMOVED + text.slice(begin.index, end).replace(/[^\n]+/g, '');
    from = end;
    KEY_BEGIN.lastIndex = end;
  }
  return out + text.slice(from);
}

/** `text` with credentials and email addresses blanked and its line count unchanged. */
export function redactSecrets(text: string): string {
  return withoutKeyBlocks(text)
    .replace(URL_LOGIN, `$1${REMOVED}/`)
    .replace(QUOTED_SECRET, `$1${REMOVED}`)
    .replace(BARE_SECRET, `$1${REMOVED}`)
    .replace(KNOWN_TOKEN, REMOVED)
    .replace(LONG_RUN, run => (looksRandom(run) ? REMOVED : run))
    .replace(EMAIL, REMOVED);
}

/** The size an SVG declares, by its width and height or else its viewBox. */
export function svgSize(source: string): { width: number; height: number } | undefined {
  const tag = /<svg\b[^<>]*>/i.exec(source)?.[0];
  if (!tag) return undefined;
  const length = (name: string) =>
    Number(new RegExp(`\\s${name}\\s*=\\s*["']\\s*(\\d+(?:\\.\\d+)?)(?:px)?\\s*["']`, 'i').exec(tag)?.[1] ?? 0);
  const box = /\sviewBox\s*=\s*["']([^"']{1,100})["']/i
    .exec(tag)?.[1]
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const width = Math.round(length('width') || box?.[2] || 0);
  const height = Math.round(length('height') || box?.[3] || 0);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

async function gitPaths(root: string, flags: string[]): Promise<string[]> {
  // core.fsmonitor names a program to run, and it comes from the folder's own config.
  const output = await git(root, ['-c', 'core.fsmonitor=false', 'ls-files', '-z', ...flags, '--exclude-standard']);
  return output.split('\0').filter(path => path && !path.endsWith('/'));
}

/** Null outside a git work tree, and for a folder git lists nothing of. */
async function gitListing(root: string): Promise<string[] | null> {
  try {
    const [listed, trackedIgnored] = await Promise.all([
      gitPaths(root, ['--cached', '--others']),
      gitPaths(root, ['--cached', '--ignored']),
    ]);
    const ignored = new Set(trackedIgnored);
    return listed.length ? listed.filter(path => !ignored.has(path)) : null;
  } catch {
    return null;
  }
}

/** Regular files only, so no symlink is followed; each folder's own .gitignore hides what is below it. */
async function walk(reader: FolderReader): Promise<string[]> {
  type Ignored = (path: string) => boolean;
  const files: string[] = [];
  const pending: { dir: string; ignored: Ignored[] }[] = [{ dir: '', ignored: [] }];
  for (let next = pending.shift(); next && files.length < WALK_MAX_FILES; next = pending.shift()) {
    const { dir } = next;
    const rules = await reader.text(posix.join(dir, '.gitignore'));
    const matcher = rules ? gitignoreMatcher(rules) : undefined;
    const ignored = matcher ? [...next.ignored, (path: string) => matcher(posix.relative(dir, path))] : next.ignored;
    try {
      for await (const entry of await opendir(join(reader.root, dir))) {
        const path = posix.join(dir, entry.name);
        if (ignored.some(hides => hides(path))) continue;
        if (entry.isFile()) files.push(path);
        else if (
          entry.isDirectory() &&
          isScannablePath(`${path}/_`) &&
          (!entry.name.startsWith('.') || entry.name === '.github')
        ) {
          pending.push({ dir: path, ignored });
        }
        if (files.length >= WALK_MAX_FILES) break;
      }
    } catch {
      // An unreadable folder is left out.
    }
  }
  return files;
}

function byQuery(files: readonly string[], query: string | undefined): string[] {
  const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return files.filter(file => {
    const path = file.toLowerCase();
    return words.every(word => path.includes(word));
  });
}

function fullestFolders(files: readonly string[]): { path: string; files: number }[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const folder = posix.dirname(file);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts]
    .map(([path, count]) => ({ path, files: count }))
    .sort((a, b) => b.files - a.files || (a.path < b.path ? -1 : 1))
    .slice(0, FOLDERS_MAX);
}

const atMost = (limit: number | undefined, fallback: number, max = fallback * 2): number =>
  limit !== undefined && Number.isFinite(limit) ? Math.min(max, Math.max(1, Math.floor(limit))) : fallback;

export async function openProjectDiscovery(folder: string): Promise<ProjectDiscovery> {
  const reader = await FolderReader.open(folder);
  let listing: Promise<{ files: string[]; known: Set<string> }> | undefined;
  const listed = () =>
    (listing ??= (async () => {
      const files = ((await gitListing(reader.root)) ?? (await walk(reader)))
        .filter(path => isScannablePath(path) && !reader.ignored(path))
        .sort();
      const known = new Set(files);
      return { files: [...known], known };
    })());

  async function locate(path: string): Promise<string | null> {
    const { known } = await listed();
    const wanted = posix.normalize(path.trim());
    if (!known.has(wanted)) return null;
    const real = await reader.locate(wanted);
    // A symlink inside the folder must not open a file the listing hides.
    return real && known.has(relative(reader.root, real).split(sep).join('/')) ? real : null;
  }

  async function text(path: string): Promise<string | null> {
    return (await locate(path)) ? reader.text(posix.normalize(path.trim())) : null;
  }

  async function measure(path: string): Promise<ArtItem | null> {
    const real = await locate(path);
    if (!real) return null;
    const size = /\.svg$/i.test(path)
      ? svgSize((await reader.text(path)) ?? '')
      : (await reader.imageFile(path))
        ? await reader.imageSize(real)
        : undefined;
    return size?.width && size.height ? { path, width: size.width, height: size.height } : null;
  }

  return {
    root: reader.root,
    locate,

    async list({ query, limit } = {}) {
      const matched = byQuery((await listed()).files, query);
      return {
        files: matched.slice(0, atMost(limit, LIST_DEFAULT)),
        total: matched.length,
        folders: fullestFolders(matched),
      };
    },

    async search({ text: wanted, query, limit }) {
      const needle = wanted.trim().toLowerCase();
      if (!needle) throw new Error('Give the text to search for.');
      const candidates = byQuery((await listed()).files, query).filter(path => TEXT_FILE.test(path));
      const searched = candidates.slice(0, SEARCH_FILES_MAX);
      const max = atMost(limit, SEARCH_DEFAULT);
      const matches: { path: string; line: number; text: string }[] = [];
      let at = 0;
      for (; at < searched.length && matches.length < max; at += BATCH) {
        const batch = searched.slice(at, at + BATCH);
        const sources = await Promise.all(batch.map(text));
        for (const [index, source] of sources.entries()) {
          if (!source?.toLowerCase().includes(needle)) continue;
          for (const [row, line] of redactSecrets(source).split('\n').entries()) {
            const column = line.toLowerCase().indexOf(needle);
            if (column === -1) continue;
            const start = Math.max(0, column - SNIPPET_MAX_CHARS / 2);
            matches.push({
              path: batch[index]!,
              line: row + 1,
              text: line.slice(start, start + SNIPPET_MAX_CHARS).trim(),
            });
          }
        }
      }
      return {
        matches: matches.slice(0, max),
        complete: matches.length <= max && at >= searched.length && searched.length === candidates.length,
      };
    },

    async read(path, startLine = 1) {
      if (!(await locate(path))) {
        throw new Error(`${path} cannot be read: it is not one of the listed project files.`);
      }
      const source = await text(path);
      if (source === null) throw new Error(`${path} cannot be read: it is too large or not a regular file.`);
      if (source.includes('\0')) throw new Error(`${path} is not a text file.`);
      const lines = redactSecrets(source).split(/\r?\n/);
      const first = Math.min(lines.length, Math.max(1, Math.floor(startLine) || 1));
      const page: string[] = [];
      let size = 0;
      let row = first - 1;
      for (; row < lines.length; row++) {
        const line = lines[row]!.slice(0, LINE_MAX_CHARS);
        if (size + line.length + 1 > READ_MAX_CHARS) break;
        page.push(line);
        size += line.length + 1;
      }
      return { text: page.join('\n'), lines: lines.length, ...(row < lines.length ? { nextLine: row + 1 } : {}) };
    },

    async art({ query, limit } = {}) {
      const candidates = byQuery((await listed()).files, query).filter(path => ART_FILE.test(path));
      const measured = candidates.slice(0, ART_MEASURED_MAX);
      const items: ArtItem[] = [];
      for (let at = 0; at < measured.length; at += BATCH) {
        const batch = await Promise.all(measured.slice(at, at + BATCH).map(measure));
        items.push(...batch.filter((item): item is ArtItem => item !== null));
      }
      return {
        items: items.slice(0, atMost(limit, ART_DEFAULT)),
        total: items.length + candidates.length - measured.length,
      };
    },
  };
}
