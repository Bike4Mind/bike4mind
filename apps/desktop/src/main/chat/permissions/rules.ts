import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDesktopWideShellRule, type PermissionList } from '@shared/permissions';
import { MCP_TOOL_PREFIX, serverSlug } from '../mcp/names';
import { own } from '@shared/ownKeys';
import {
  caseFolded,
  guardForm,
  guardFormWithin,
  ownLocation,
  realpathSyncNearest,
  withDriveSpellings,
} from '../tools/paths';
import {
  isConfigFolder,
  isProjectLoadedPath,
  isProjectSettingsPath,
  protectedPlaceAt,
  realWrites,
  treeReachesProtected,
  type ProtectedRoot,
} from './protectedPlaces';

type RuleKind = 'shell' | 'path' | 'domain' | 'plain';

interface ToolMapping {
  tools: readonly string[];
  kind: RuleKind;
}

/**
 * Claude Code's tool names and the desktop tools each one governs. The one place the mapping
 * lives: parsing, the card's derived rules and the Settings screen all read it.
 */
export const CLAUDE_CODE_TOOLS: Readonly<Record<string, ToolMapping>> = {
  Bash: { tools: ['bash_execute', 'bash_background'], kind: 'shell' },
  BashOutput: { tools: ['bash_output'], kind: 'plain' },
  KillShell: { tools: ['bash_kill'], kind: 'plain' },
  Read: { tools: ['file_read', 'glob_files', 'grep_search'], kind: 'path' },
  Glob: { tools: ['glob_files'], kind: 'plain' },
  Grep: { tools: ['grep_search'], kind: 'plain' },
  Edit: { tools: ['file_edit', 'file_write', 'apply_patch'], kind: 'path' },
  MultiEdit: { tools: ['file_edit', 'apply_patch'], kind: 'path' },
  Write: { tools: ['file_write'], kind: 'path' },
  WebFetch: { tools: ['web_fetch'], kind: 'domain' },
  WebSearch: { tools: ['web_search'], kind: 'plain' },
  // Desktop's own, saved by "Always allow" on the card for a site the user is signed in to.
  BrowserSite: {
    tools: [
      'browser_navigate',
      'browser_tabs',
      'browser_snapshot',
      'browser_click',
      'browser_type',
      'browser_press',
      'browser_scroll',
      'browser_back',
      'browser_screenshot',
      'browser_evaluate',
    ],
    kind: 'domain',
  },
};

const DESKTOP_KIND = new Map<string, RuleKind>(
  Object.values(CLAUDE_CODE_TOOLS).flatMap(({ tools, kind }) => tools.map(tool => [tool, kind] as const))
);
// Glob and Grep are plain in Claude Code, but their desktop tools take Read's path rules.
for (const tool of CLAUDE_CODE_TOOLS.Read.tools) DESKTOP_KIND.set(tool, 'path');

const READ_TOOL = 'file_read';
const EDIT_TOOL = 'file_edit';

export type RuleMatcher =
  | { kind: 'any' }
  | { kind: 'shell'; exact: boolean; literal: string; pattern: RegExp }
  | { kind: 'path'; spec: string }
  | { kind: 'domain'; host: string; wildcard: boolean }
  | { kind: 'mcp'; server: string; tool: string | null };

export interface ParsedRule {
  text: string;
  /** The desktop tools the rule governs; empty for an MCP rule, which is matched by server instead. */
  tools: readonly string[];
  matcher: RuleMatcher;
}

export type ParseResult = { ok: true; rule: ParsedRule } | { ok: false; reason: string };

const SHAPE = /^([A-Za-z_][A-Za-z0-9_*-]*)(?:\((.*)\))?$/s;
/** A desktop tool's own name, which only the desktop's own rules may use. */
export const NATIVE_NAME = /^[a-z][a-z0-9_]*$/;
export const DESKTOP_USER_SOURCE_ID = 'desktop-user';

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function shellMatcher(spec: string): RuleMatcher | string {
  if (spec === '*') return { kind: 'any' };
  let body = spec;
  let prefix = false;
  if (body.endsWith(':*') || body.endsWith(' *')) {
    body = body.slice(0, -2);
    prefix = true;
  }
  if (body.trim() === '') return 'names no command';
  const star = body.indexOf('*');
  const source = body.split('*').map(escapeRegex).join('.*');
  // `ls *` must not cover `lsof`; a prefix ending in punctuation (`node -e '`) needs no boundary.
  const tail = prefix ? (/[A-Za-z0-9_]$/.test(body) ? '(?:\\s.*)?' : '.*') : '';
  return {
    kind: 'shell',
    exact: !prefix && star === -1,
    literal: star === -1 ? body : body.slice(0, star),
    pattern: new RegExp(`^${source}${tail}$`, 's'),
  };
}

/**
 * No specifier, `*`, `domain:*`, or a wildcard over a single label such as `domain:*.com`: no one site.
 * This stops the shapes a card could never have saved, not every broad hand-typed rule: a wildcard over a
 * multi-label suffix (`*.co.uk`, `*.github.io`) is accepted.
 */
function coversEverySite(spec: string | undefined): boolean {
  if (spec === undefined || spec === '*') return true;
  const host = spec.startsWith('domain:') ? spec.slice('domain:'.length).trim().toLowerCase() : null;
  if (host === null) return false;
  return host === '*' || (host.startsWith('*.') && !host.slice(2).includes('.'));
}

/** The rule name a signed-in-site card saves (permissions/subject.ts). */
export const BROWSER_SITE_RULE = 'BrowserSite';

function domainMatcher(spec: string, allowsEverySite = true): RuleMatcher | string {
  if (!spec.startsWith('domain:')) {
    return allowsEverySite
      ? 'Web rules take domain:<host>, or no specifier for every site'
      : 'Web rules take domain:<host>';
  }
  const host = spec.slice('domain:'.length).trim().toLowerCase();
  if (!host || /[/\s]/.test(host)) return 'not a host name';
  return host.startsWith('*.')
    ? { kind: 'domain', host: host.slice(2), wildcard: true }
    : { kind: 'domain', host, wildcard: false };
}

/**
 * Parse one rule. `native` admits the desktop's own tool names (`session_spawn`) as well, which
 * only the desktop's own rules may use: in a Claude Code file such a name means nothing.
 */
export function parseRule(text: string, options: { native?: boolean; list?: PermissionList } = {}): ParseResult {
  const trimmed = text.trim();
  const shape = SHAPE.exec(trimmed);
  if (!shape) return { ok: false, reason: 'not a rule: expected Tool or Tool(specifier)' };
  const [, name, spec] = shape;

  if (isDesktopWideShellRule(name)) {
    if (!options.native || spec !== undefined || (options.list !== undefined && options.list !== 'allow')) {
      return { ok: false, reason: `${name} is a Desktop allow rule and takes no specifier` };
    }
    return { ok: true, rule: { text: trimmed, tools: [], matcher: { kind: 'any' } } };
  }

  if (name.startsWith(MCP_TOOL_PREFIX)) {
    if (spec !== undefined) return { ok: false, reason: 'MCP rules take no specifier' };
    const rest = name.slice(MCP_TOOL_PREFIX.length);
    const split = rest.indexOf('__');
    const server = split === -1 ? rest : rest.slice(0, split);
    const tool = split === -1 ? null : rest.slice(split + 2);
    if (!server) return { ok: false, reason: 'names no MCP server' };
    return {
      ok: true,
      rule: {
        text: trimmed,
        tools: [],
        matcher: { kind: 'mcp', server: serverSlug(server), tool: tool && tool !== '*' ? cleanToolName(tool) : null },
      },
    };
  }

  const mapping = own(CLAUDE_CODE_TOOLS, name);
  if (!mapping) {
    if (options.native && NATIVE_NAME.test(name)) {
      const kind = DESKTOP_KIND.get(name);
      if (spec !== undefined && kind !== 'shell') return { ok: false, reason: `${name} takes no specifier here` };
      if (spec !== undefined) return withMatcher(trimmed, [name], shellMatcher(spec));
      return { ok: true, rule: { text: trimmed, tools: [name], matcher: { kind: 'any' } } };
    }
    return { ok: false, reason: `no desktop tool for ${name}` };
  }
  // An allow rule for every signed-in site is never what a card saved; a deny or ask rule of that shape is fine.
  if (name === BROWSER_SITE_RULE && options.list === 'allow' && coversEverySite(spec)) {
    return { ok: false, reason: `${name} allow rules name one site or a subdomain wildcard: ${name}(domain:<host>)` };
  }
  // A Claude Code settings file may not grant it; its deny and ask rules only restrict, so they stay.
  if (name === BROWSER_SITE_RULE && !options.native && options.list !== 'ask' && options.list !== 'deny') {
    return { ok: false, reason: `${name} is Desktop's own rule: a Claude Code settings file cannot grant it` };
  }
  if (spec === undefined || spec === '*')
    return { ok: true, rule: { text: trimmed, tools: mapping.tools, matcher: { kind: 'any' } } };
  if (spec.trim() === '') return { ok: false, reason: 'empty specifier' };
  switch (mapping.kind) {
    case 'shell':
      return withMatcher(trimmed, mapping.tools, shellMatcher(spec));
    case 'domain':
      return withMatcher(
        trimmed,
        mapping.tools,
        domainMatcher(spec, !(name === BROWSER_SITE_RULE && options.list === 'allow'))
      );
    case 'path':
      return { ok: true, rule: { text: trimmed, tools: mapping.tools, matcher: { kind: 'path', spec: spec.trim() } } };
    default:
      return { ok: false, reason: `${name} takes no specifier` };
  }
}

function withMatcher(text: string, tools: readonly string[], matcher: RuleMatcher | string): ParseResult {
  return typeof matcher === 'string' ? { ok: false, reason: matcher } : { ok: true, rule: { text, tools, matcher } };
}

/** The same cleaning McpManager gives a remote tool name, so a rule and a call compare alike. */
export function cleanToolName(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** What a path rule is resolved against: `~/`, a leading `/` (the settings file's project or home), and a bare relative path. */
export interface PathBase {
  home: string;
  root: string | null;
  cwd: string | null;
}

function globToRegExp(glob: string): RegExp {
  const pattern = glob.endsWith('/') ? `${glob}**` : glob;
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += escapeRegex(char);
  }
  // gitignore: a pattern naming a directory covers everything inside it.
  return new RegExp(`^${source}(?:/.*)?$`, 's');
}

/**
 * A gitignore-style path rule as a matcher on absolute paths. `//x` is absolute, `~/x` is under
 * home, `/x` is under `base.root`, and anything else is under `base.cwd` - at any depth when it
 * names no directory, as in gitignore. Null when the rule needs a base this context lacks.
 */
export function compilePathGlob(spec: string, base: PathBase): RegExp | null {
  const expanded = absolutePathGlob(spec, base);
  return expanded === null ? null : globToRegExp(expanded);
}

function absolutePathGlob(spec: string, base: PathBase): string | null {
  const trim = (directory: string) => directory.replace(/\/+$/, '');
  if (spec.startsWith('//')) return spec.slice(1);
  if (spec === '~' || spec.startsWith('~/')) return trim(base.home) + spec.slice(1);
  if (spec.startsWith('/')) return base.root ? trim(base.root) + spec : null;
  if (!base.cwd) return null;
  const relative = spec.startsWith('./') ? spec.slice(2) : spec;
  const anyDepth = !relative.replace(/\/+$/, '').includes('/');
  return `${trim(base.cwd)}/${anyDepth ? '**/' : ''}${relative}`;
}

export interface RuleSource {
  id: string;
  label: string;
  path?: string;
}

type CompiledMatcher = Exclude<RuleMatcher, { kind: 'path' }> | { kind: 'path'; pattern: RegExp; searchRoot: string };

export interface CompiledRule {
  text: string;
  list: PermissionList;
  source: RuleSource;
  tools: readonly string[];
  matcher: CompiledMatcher;
}

/** Null when a path rule cannot be resolved in this context (a relative rule with no project). */
export function compileRule(
  parsed: ParsedRule,
  list: PermissionList,
  source: RuleSource,
  base: PathBase
): CompiledRule | null {
  const { matcher } = parsed;
  if (matcher.kind !== 'path') return { text: parsed.text, list, source, tools: parsed.tools, matcher };
  const absolute = absolutePathGlob(matcher.spec, base);
  if (absolute === null) return null;
  const wildcard = absolute.search(/[*?]/);
  // Before a wildcard the final component may itself be partial (`secr*`), so use its parent.
  const prefix = wildcard === -1 ? absolute : dirname(absolute.slice(0, wildcard) + 'x');
  const searchRoot = prefix.replace(/\/+$/, '') || '/';
  return {
    text: parsed.text,
    list,
    source,
    tools: parsed.tools,
    matcher: { kind: 'path', pattern: globToRegExp(absolute), searchRoot },
  };
}

export interface ShellSubjectCommand {
  text: string;
  words?: string;
  expanded?: string;
  coverable: boolean;
  opaque?: string;
  /** See ApprovalPart.fromText. */
  fromText?: true;
}

/** One tool call, reduced to what a rule can name. */
export interface PermissionSubject {
  tool: string;
  shell?: {
    script: string;
    commands: readonly ShellSubjectCommand[];
    directories: readonly string[];
    paths?: readonly string[];
    /**
     * The scan read every part of the script, so what it names is in `paths`, `writes` and the folders below; absent
     * for a script it could not follow, where text that names `.claude` anywhere is no allow rule's to cover.
     */
    followed?: boolean;
    /** Folders a glob or an expanded operand reaches anything under: a protected folder within or below one is reached. */
    globFolders?: readonly string[];
    /** As globFolders, but reached only through names without a leading dot directly under each. */
    dotlessGlobFolders?: readonly string[];
    /** Paths in a WSL distro no root is in: no allow rule covers a call that names one. */
    ungranted?: readonly string[];
    /** Files the script writes, including in place (`git apply`, `patch`, `sed -i`). */
    writes?: readonly string[];
    /** Folders whose contents the script may rewrite. */
    writtenTrees?: readonly string[];
  };
  paths?: readonly string[];
  /** A search may read descendants of any named path, rather than only the named file. */
  recursive?: boolean;
  host?: string;
  mcp?: { server: string; tool: string };
  irreversible?: boolean;
}

export type PermissionVerdict = { decision: PermissionList; rule: CompiledRule } | { decision: null };

const NO_VERDICT: PermissionVerdict = { decision: null };

/** Shell text that names a permission file, which an allow rule never waves through. */
const NAMES_RULE_FILE = /\.claude|permission-rules/;

function within(root: string, candidate: string): boolean {
  return guardFormWithin(guardForm(root), guardForm(candidate));
}

/** On Windows, the `/mnt/<drive>/...` spelling of a guard-form drive path, else null. */
function wslMountSpelling(guardRoot: string): string | null {
  const match = /^([a-z]):(?:\/(.*))?$/.exec(guardRoot);
  return match ? `/mnt/${match[1]}/${match[2] ?? ''}` : null;
}

/** The protected roots, or a provider that is read on each decision. */
export type ProtectedRoots = readonly ProtectedRoot[] | (() => readonly ProtectedRoot[]);

/**
 * A protected root in each spelling the checks compare against. `config` for a Claude config folder, whose
 * entries the protected-places table lists; any other root is protected whole.
 */
interface GuardRoot {
  folded: string;
  form: string;
  mount: string | null;
  config: boolean;
}

function guardRoot(root: ProtectedRoot): GuardRoot {
  const path = typeof root === 'string' ? root : root.configFolder;
  const form = guardForm(path);
  return {
    folded: caseFolded(path),
    form,
    mount: process.platform === 'win32' ? wslMountSpelling(form) : null,
    config: typeof root !== 'string',
  };
}

/**
 * Whether shell text names a root. A config folder named in text only counts when the scan could not follow the
 * script (`followed` false): a followed script's paths are checked against the table instead.
 */
function scriptNamesRoot(script: string, roots: readonly GuardRoot[], followed: boolean): boolean {
  const folded = caseFolded(script);
  const text = guardForm(script);
  return roots.some(
    root =>
      !(followed && root.config) &&
      (folded.includes(root.folded) || text.includes(root.form) || (root.mount !== null && text.includes(root.mount)))
  );
}

function isProtectedPath(path: string, roots: readonly GuardRoot[]): boolean {
  const all = spellings(path);
  return (
    all === null ||
    all.some(spelling => {
      const form = guardForm(spelling);
      return (
        isProjectSettingsPath(form) ||
        roots.some(root =>
          root.config
            ? isConfigFolder(root.form, form) || protectedPlaceAt(root.form, form) !== undefined
            : guardFormWithin(root.form, form)
        )
      );
    })
  );
}

/** Whether a write target, in any spelling, is a project place Claude loads or runs next time. */
function isLoadedPlaceWrite(path: string): boolean {
  return (spellings(path) ?? [path]).some(spelling => isProjectLoadedPath(guardForm(spelling)));
}

/**
 * Inside a protected folder, or above one: `cd ~ && cp x .claude/settings.json` reaches it from home.
 * `dotless` when only names without a leading dot are reached directly under `directory`.
 */
function isProtectedFolder(directory: string, roots: readonly GuardRoot[], dotless = false): boolean {
  const all = spellings(directory);
  return (
    all === null ||
    all.some(spelling => {
      const form = guardForm(spelling);
      return roots.some(root =>
        root.config ? treeReachesProtected(root.form, form, dotless) : folderReaches(form, root.form, dotless)
      );
    })
  );
}

/** The parts of a shell call the protected floor reads. */
export type ShellReach = Pick<
  NonNullable<PermissionSubject['shell']>,
  'script' | 'paths' | 'globFolders' | 'dotlessGlobFolders' | 'writes' | 'writtenTrees' | 'followed'
>;

/** Whether a path, or shell text, names `.claude` or the permission rules file anywhere. */
export const namesRuleFile = (path: string): boolean => NAMES_RULE_FILE.test(caseFolded(path));

const NAMES_RULES_ONLY = /permission-rules/;

/**
 * `.claude` where it can open a path component, or the rules file. Right after literal file-name characters it is
 * part of that name (`ChatService.claude.test.ts`); right after a `$NAME` expansion it still counts, as the value
 * may end in `/`, and as a short option's attached value (`-o.claude/settings.json`) it is a path too. A literal
 * assignment's value is in the text itself, so `T=.claude/x; ... > "$T"` counts. Quotes and backslashes are dropped
 * first, as the shell removes them.
 */
const NAMES_SETTINGS_PLACE =
  /(?<![\w-])\.claude|(?:^|[\s"'=,{(])-[A-Za-z]+\.claude|\$(?:[A-Za-z_]\w*|\d)\.claude|permission-rules/;

/** Shell text with each backslash-newline removed, as bash joins a word continued across lines. */
const joinedLines = (text: string): string => text.replace(/\\\r?\n/g, '');

/** Whether shell text names a place a settings or rules file can be at; see NAMES_SETTINGS_PLACE. */
export const namesSettingsPlace = (text: string): boolean =>
  NAMES_SETTINGS_PLACE.test(caseFolded(joinedLines(text)).replace(/["'\\]/g, ''));

/** Whether `tree` holds a `.claude` entry; one that cannot be looked at counts as holding it. */
function holdsSettings(tree: string): boolean {
  try {
    return lstatSync(join(tree, '.claude'), { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOTDIR';
  }
}

/**
 * `byName` refuses any text that merely names the rules file, as no allow rule may cover it, and, for a script the
 * scan could not follow, any text or path that names `.claude`. A followed script's paths are checked against the
 * protected-places table, so naming a released folder of `.claude` is no reason to refuse.
 */
function floorRefuses(shell: ShellReach, roots: readonly GuardRoot[], byName = true): boolean {
  const script = joinedLines(shell.script);
  const followed = shell.followed === true;
  const textTest = followed ? NAMES_RULES_ONLY : NAMES_RULE_FILE;
  if ((byName && textTest.test(caseFolded(script))) || scriptNamesRoot(script, roots, followed)) return true;
  // A path below a config folder is decided by the table; any other `.claude` (a project's) is named as before.
  const belowConfigFolder = (path: string): boolean => {
    const form = guardForm(path);
    return roots.some(root => root.config && form !== root.form && guardFormWithin(root.form, form));
  };
  const named = (path: string): boolean =>
    byName &&
    (followed
      ? NAMES_RULE_FILE.test(caseFolded(path)) && !belowConfigFolder(path)
      : NAMES_RULE_FILE.test(caseFolded(path)));
  const files = [...(shell.paths ?? []), ...(shell.writes ?? [])];
  if (files.some(path => isProtectedPath(path, roots) || named(path))) return true;
  // Only a write changes what a project's loaded places hold; `git add` of one, or a read, does not.
  const writes = shell.writes ?? [];
  if ([...realWrites(writes), ...(shell.writtenTrees ?? [])].some(isLoadedPlaceWrite)) return true;
  if (shell.globFolders?.some(folder => isProtectedFolder(folder, roots))) return true;
  if (shell.dotlessGlobFolders?.some(folder => isProtectedFolder(folder, roots, true))) return true;
  // A rewritten tree holding a `.claude` folder may rewrite the settings in it.
  return (shell.writtenTrees ?? []).some(tree => isProtectedFolder(tree, roots) || named(tree) || holdsSettings(tree));
}

/**
 * Whether a shell call reaches a protected root, a settings file, or a rewritten tree holding `.claude`: the floor
 * no allow rule lifts, less the refusal of anything that merely names `.claude`, which auto mode leaves to the
 * file tools' rules.
 */
export function shellReachesProtected(shell: ShellReach, roots: readonly ProtectedRoot[]): boolean {
  return floorRefuses(shell, roots.map(guardRoot), false);
}

function hostMatches(host: string, rule: { host: string; wildcard: boolean }): boolean {
  const lower = host.toLowerCase();
  return rule.wildcard ? lower.endsWith(`.${rule.host}`) : lower === rule.host;
}

/**
 * Every rule that applies to one session, compiled once and indexed by tool, so a check per call
 * is a map lookup and a few regex tests.
 *
 * deny beats ask beats allow, whichever source each came from. Allow has floors no rule lifts:
 * an irreversible call; a shell sub-command the scan cannot read (`eval`, `bash -c "$X"`), unless
 * the rule names that form; one it could not normalise (an env assignment, a write redirect),
 * unless an exact rule names it; a folder outside the shared ones, unless a Read or Edit rule
 * covers it; and anything that reaches a permission file, which would let a call write its own
 * permissions.
 */
export class PermissionRuleSet {
  private readonly byTool = new Map<string, CompiledRule[]>();
  private readonly mcp: CompiledRule[] = [];
  private readonly folderAllows: CompiledRule[] = [];
  private readonly protectedRoots: () => readonly ProtectedRoot[];
  private guards: { roots: readonly ProtectedRoot[]; compiled: readonly GuardRoot[] } | null = null;

  constructor(
    readonly rules: readonly CompiledRule[],
    protectedRoots: ProtectedRoots = [],
    private readonly unresolvedProtected: () => readonly string[] = () => []
  ) {
    this.protectedRoots = typeof protectedRoots === 'function' ? protectedRoots : () => protectedRoots;
    for (const rule of rules) {
      if (rule.matcher.kind === 'mcp') this.mcp.push(rule);
      for (const tool of rule.tools) {
        const bucket = this.byTool.get(tool) ?? [];
        bucket.push(rule);
        this.byTool.set(tool, bucket);
      }
      if (
        rule.list === 'allow' &&
        (rule.tools.includes(READ_TOOL) || rule.tools.includes(EDIT_TOOL)) &&
        (rule.matcher.kind === 'path' || rule.matcher.kind === 'any')
      ) {
        this.folderAllows.push(rule);
      }
    }
  }

  get size(): number {
    return this.rules.length;
  }

  /** Read per decision: a protected root that could not be resolved yet is retried by its provider. */
  private get guardRoots(): readonly GuardRoot[] {
    const roots = this.protectedRoots();
    if (this.guards?.roots !== roots) this.guards = { roots, compiled: roots.map(guardRoot) };
    return this.guards.compiled;
  }

  evaluate(subject: PermissionSubject): PermissionVerdict {
    const ownRules = subject.mcp ? this.mcp : (this.byTool.get(subject.tool) ?? []);
    // Permission to read a file locally does not authorize sharing it with a site.
    const rules =
      subject.tool === 'browser_upload'
        ? [...ownRules, ...(this.byTool.get(READ_TOOL) ?? []).filter(rule => rule.list !== 'allow')]
        : ownRules;
    if (rules.length === 0) return NO_VERDICT;
    const deny = rules.find(each => each.list === 'deny' && this.touches(each, subject, false));
    if (deny) return { decision: 'deny', rule: deny };
    // A text part of an unreadable script may be a slice of a quoted string, so a deny rule naming only
    // such a part asks rather than refuses (shellText.ts).
    const ask = rules.find(each => each.list !== 'allow' && this.touches(each, subject));
    if (ask) return { decision: 'ask', rule: ask };
    if (subject.irreversible) return NO_VERDICT;
    const rule = this.allowing(
      rules.filter(each => each.list === 'allow'),
      subject
    );
    return rule ? { decision: 'allow', rule } : NO_VERDICT;
  }

  /** Whether a folder outside the shared ones is covered by a Read or Edit allow rule. */
  coversFolder(directory: string): boolean {
    if (isProtectedFolder(directory, this.guardRoots)) return false;
    const probe = `${directory.replace(/\/+$/, '')}/x`;
    return this.folderAllows.some(
      rule =>
        rule.matcher.kind === 'any' ||
        (rule.matcher.kind === 'path' && (rule.matcher.pattern.test(directory) || rule.matcher.pattern.test(probe)))
    );
  }

  /** deny and ask: the rule names ANY part of the call; `textParts` false skips an unreadable script's text parts. */
  private touches(rule: CompiledRule, subject: PermissionSubject, textParts = true): boolean {
    const { matcher } = rule;
    switch (matcher.kind) {
      case 'any':
        return true;
      case 'shell':
        return (subject.shell?.commands ?? []).some(
          command =>
            (textParts || !command.fromText) &&
            (matcher.pattern.test(command.text) ||
              (command.words !== undefined && matcher.pattern.test(command.words)) ||
              (command.expanded !== undefined && matcher.pattern.test(command.expanded)))
        );
      case 'path':
        // The probe makes `Read(~/.ssh/**)` refuse a search rooted at ~/.ssh itself.
        return (subject.paths ?? []).some(
          path =>
            matcher.pattern.test(path) ||
            matcher.pattern.test(`${path}/x`) ||
            (subject.recursive === true && (within(path, matcher.searchRoot) || within(matcher.searchRoot, path)))
        );
      case 'domain':
        return subject.host !== undefined && hostMatches(subject.host, matcher);
      case 'mcp':
        return this.mcpMatches(matcher, subject);
    }
  }

  /**
   * The allow rule covering each sub-command of a shell call, or null for one no rule covers; null as a whole
   * when a floor holds for the whole script (see `allowing`), when no rule could cover any part, and for a call
   * a deny or ask rule names. Folders outside the shared ones are not checked here: see `coversFolder`.
   */
  shellParts(subject: PermissionSubject): (CompiledRule | null)[] | null {
    const shell = subject.shell;
    const rules = this.byTool.get(subject.tool) ?? [];
    if (!shell || subject.irreversible || rules.length === 0 || this.unresolvedProtected().length > 0) return null;
    if (shell.ungranted?.length || floorRefuses(shell, this.guardRoots)) return null;
    if (rules.some(rule => rule.list !== 'allow' && this.touches(rule, subject))) return null;
    const allows = rules.filter(rule => rule.list === 'allow');
    return shell.commands.map(command => allows.find(rule => this.coversCommand(rule, command)) ?? null);
  }

  /**
   * An allow rule for the whole tool (`Bash(*)`) when no deny or ask rule names the call. Unlike `evaluate`,
   * which keeps it off an opaque command, this is not a verdict: the kernel lets it settle only the effects
   * `COVER` marks `wholeTool` (decide.ts).
   */
  wholeToolAllow(subject: PermissionSubject): CompiledRule | null {
    if (subject.mcp || this.unresolvedProtected().length > 0) return null;
    const rules = this.byTool.get(subject.tool) ?? [];
    if (rules.some(rule => rule.list !== 'allow' && this.touches(rule, subject))) return null;
    return rules.find(rule => rule.list === 'allow' && rule.matcher.kind === 'any') ?? null;
  }

  /** allow: EVERY part of the call is covered, and no floor applies. The first covering rule, for the report. */
  private allowing(rules: readonly CompiledRule[], subject: PermissionSubject): CompiledRule | null {
    if (rules.length === 0) return null;
    if (this.unresolvedProtected().length > 0) return null;
    if (subject.shell) {
      const parts = this.shellParts(subject);
      if (!parts?.length || parts.some(rule => rule === null)) return null;
      if (!subject.shell.directories.every(directory => this.coversFolder(directory))) return null;
      return parts[0];
    }
    if (subject.paths) {
      const { paths } = subject;
      if (paths.length === 0 || paths.some(path => isProtectedPath(path, this.guardRoots))) return null;
      let first: CompiledRule | null = null;
      for (const path of paths) {
        const rule = rules.find(
          each => each.matcher.kind === 'any' || (each.matcher.kind === 'path' && each.matcher.pattern.test(path))
        );
        if (!rule) return null;
        first ??= rule;
      }
      return first;
    }
    return rules.find(rule => this.touches(rule, subject)) ?? null;
  }

  private coversCommand(rule: CompiledRule, command: ShellSubjectCommand): boolean {
    const { matcher } = rule;
    const words = command.words ?? command.text;
    // A bare Bash rule is the emptiest prefix, so it names no opaque form either.
    if (matcher.kind === 'any') return command.coverable && !command.opaque;
    if (matcher.kind !== 'shell') return false;
    if (!command.coverable) return matcher.exact && matcher.pattern.test(words);
    if (command.opaque) {
      return (matcher.exact || matcher.literal.trimEnd().startsWith(command.opaque)) && matcher.pattern.test(words);
    }
    return matcher.pattern.test(words) || matcher.pattern.test(command.text);
  }

  private mcpMatches(matcher: Extract<CompiledMatcher, { kind: 'mcp' }>, subject: PermissionSubject): boolean {
    if (!subject.mcp || subject.mcp.server !== matcher.server) return false;
    return matcher.tool === null || cleanToolName(subject.mcp.tool) === matcher.tool;
  }
}

/**
 * Whether reaching everything under `folder` reaches `root`, both in guard form: `folder` is inside it or above
 * it. `dotless` when the names directly under `folder` that are reached never start with a dot, as for `ls *`.
 */
export function folderReaches(folder: string, root: string, dotless = false): boolean {
  if (guardFormWithin(root, folder)) return true;
  if (!guardFormWithin(folder, root)) return false;
  return !dotless || !root.slice(folder.length).replace(/^\/+/, '').startsWith('.');
}

/**
 * The lexical and real spellings of `path`, plus any WSL drive spelling, case folded where volumes ignore case.
 * Also its own location, a final link unfollowed. Null when either cannot be resolved; the callers then treat it as protected.
 */
function spellings(path: string): string[] | null {
  const real = isAbsolute(path) ? realpathSyncNearest(path) : path;
  const own = ownLocation(path);
  if (real === null || own === null) return null;
  return withDriveSpellings([path, real, own]).map(spelling => caseFolded(spelling));
}
