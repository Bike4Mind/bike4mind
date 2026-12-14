/**
 * Shared help-article loader.
 *
 * Single source of truth for WHICH markdown files count as help content and HOW
 * they are parsed. Consumed by:
 * - build-help-index.ts    - turns articles into the runtime help-index.json
 * - validate-help-content.ts - validates links/images/anchors/frontmatter
 *
 * Keeping the file selection (categories, exclusions) and parsing (slug, category,
 * headings) in one place ensures the validator and the index never disagree about
 * what the help corpus is.
 */

import { glob } from 'glob';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { parseFrontmatter } from '@bike4mind/common/utils/frontmatter';
import type { HelpHeading, HelpFrontmatter, HelpAccessLevel } from './types.js';
import { stripMarkdownFormatting, toAnchor } from './utils.js';

// ES module compatibility
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Absolute path to the docs-site content root. */
export const DOCS_ROOT = path.resolve(__dirname, '../../../docs-site/docs');

/**
 * Categories to include as user-facing help content.
 * Technical docs, API docs, deployment, etc. are excluded.
 */
export const INCLUDED_CATEGORIES = ['features', 'desktop', 'admin'];

/** Maps each included category to its access level for runtime filtering. */
export const CATEGORY_ACCESS_LEVELS: Record<string, HelpAccessLevel> = {
  features: 'public',
  desktop: 'public',
  admin: 'admin',
};

/**
 * The producer half of the access-level split, and the one place it can fail open.
 *
 * Throws rather than defaulting: this value decides which output root bundle-help-content.ts
 * copies an article into, and the public root is served unauthenticated by Next. A category added
 * to INCLUDED_CATEGORIES but not mapped here would otherwise publish every article in it as
 * public help content on a green build with no warning.
 */
export function accessLevelForCategory(topCategory: string): HelpAccessLevel {
  // hasOwn, not a truthiness check: a category named `constructor` or `toString` would otherwise
  // resolve to an inherited Object member and skip the throw.
  const accessLevel = Object.hasOwn(CATEGORY_ACCESS_LEVELS, topCategory)
    ? CATEGORY_ACCESS_LEVELS[topCategory]
    : undefined;
  if (!accessLevel) {
    throw new Error(
      `Help category "${topCategory}" has no CATEGORY_ACCESS_LEVELS entry in loadHelpArticles.ts. ` +
        'Add one: an unmapped category would be published as unauthenticated public help content.'
    );
  }
  return accessLevel;
}

/**
 * Directories (relative to a category root) to exclude wholesale.
 * `quest-examples` holds generated example quest logs with no frontmatter - they
 * are not user-facing help and never appear in the served index.
 */
export const EXCLUDED_DIRS = ['quest-examples'];

/** Files to exclude even within included categories. */
export const EXCLUDED_FILES = [
  'master-documentation-plan.md',
  'to-do.md',
  'system-secrets-management.md',
  'research-mode-implementation.md',
  'notebook-splash-design.md',
  'notebook-import-export.md',
  'gamedev-powered-roadmap.md',
  'artifacts-system-roadmap.md',
  'feature-flags.md',
  'questmaster-export.md',
  'accounts.md',
];

/** A parsed help article, before any consumer-specific shaping. */
export interface LoadedHelpArticle {
  /** Absolute path on disk. */
  filePath: string;
  /** Path relative to DOCS_ROOT (e.g. "features/notebooks.md"). */
  relativePath: string;
  /** URL slug (e.g. "features/notebooks"); "" for a root index. */
  slug: string;
  /** Category directory (e.g. "features" or "features/sub"). */
  category: string;
  /** Access level derived from the top-level category. */
  accessLevel: HelpAccessLevel;
  /** Parsed frontmatter. */
  frontmatter: HelpFrontmatter;
  /** Markdown body with frontmatter stripped. */
  content: string;
  /** Headings extracted from the body, with canonical anchors. */
  headings: HelpHeading[];
}

/** Extract headings from markdown content, computing canonical anchors. */
export function extractHeadings(content: string): HelpHeading[] {
  const headingRegex = /^(#{1,6})\s+(.+)$/gm;
  const headings: HelpHeading[] = [];
  let match;

  while ((match = headingRegex.exec(content)) !== null) {
    const level = match[1].length;
    const rawText = match[2].trim();
    // Strip markdown formatting for clean display text
    const text = stripMarkdownFormatting(rawText);
    headings.push({
      level,
      text,
      anchor: toAnchor(text),
    });
  }

  return headings;
}

/** Generate a slug from an absolute file path (mirrors runtime routing). */
export function filePathToSlug(filePath: string): string {
  const relativePath = path.relative(DOCS_ROOT, filePath);
  let slug = relativePath.replace(/\.md$/, '');

  // Remove index from the slug (e.g., "features/index" -> "features")
  if (slug.endsWith('/index')) {
    slug = slug.replace(/\/index$/, '');
  } else if (slug === 'index') {
    slug = '';
  }

  // Normalize Windows separators to URL separators
  return slug.replace(/\\/g, '/');
}

/** Get the category (first directory) from an absolute file path. */
export function getCategory(filePath: string): string {
  const relativePath = path.relative(DOCS_ROOT, filePath);
  const parts = relativePath.split(path.sep);

  // Return the first directory, or 'root' for top-level files
  if (parts.length > 1) {
    return parts[0];
  }
  return 'root';
}

/**
 * Find all help-article file paths (absolute), applying category inclusion and
 * file exclusion. Returns glob traversal order, which is stable on one machine but
 * differs between machines - so callers that need a reproducible order must impose
 * their own. The index builder does: see `compareEntries` in build-help-index.ts.
 */
export async function findHelpArticleFiles(): Promise<string[]> {
  const categoryPatterns = INCLUDED_CATEGORIES.map(cat => `${cat}/**/*.md`);

  const files: string[] = [];
  for (const pattern of categoryPatterns) {
    const categoryFiles = await glob(pattern, {
      cwd: DOCS_ROOT,
      absolute: true,
      ignore: ['**/node_modules/**'],
    });
    files.push(...categoryFiles);
  }

  return files.filter(file => {
    if (EXCLUDED_FILES.includes(path.basename(file))) return false;
    const segments = path.relative(DOCS_ROOT, file).split(path.sep);
    return !segments.some(seg => EXCLUDED_DIRS.includes(seg));
  });
}

/**
 * Load and parse every help article. Unlike the index builder, this does NOT
 * skip articles missing a title - that check is left to consumers (the validator
 * reports it as an error; the index builder skips it).
 */
export async function loadHelpArticles(): Promise<LoadedHelpArticle[]> {
  // Up front, because an included-but-empty category has no article to trip the per-article check.
  for (const category of INCLUDED_CATEGORIES) accessLevelForCategory(category);

  const files = await findHelpArticleFiles();
  const articles: LoadedHelpArticle[] = [];

  for (const filePath of files) {
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    const { data, content } = parseFrontmatter(fileContent);
    const frontmatter = data as HelpFrontmatter;

    const category = getCategory(filePath);
    const topCategory = category.split('/')[0];

    articles.push({
      filePath,
      relativePath: path.relative(DOCS_ROOT, filePath),
      slug: filePathToSlug(filePath),
      category,
      accessLevel: accessLevelForCategory(topCategory),
      frontmatter,
      content,
      headings: extractHeadings(content),
    });
  }

  return articles;
}
