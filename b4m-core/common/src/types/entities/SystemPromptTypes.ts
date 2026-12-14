import { IMongoDocument } from '.';

/**
 * Admin System Prompt - Configurable system prompts managed via the Admin Panel
 *
 * Named "IAdminSystemPrompt" to distinguish from ISystemPrompt in ProjectTypes.ts
 * (which is a simple { fileId, enabled } reference for project-scoped file prompts).
 *
 * Supports:
 * - Versioning and audit trail
 * - Variable substitution (e.g., {{searchQuery}}, {{userName}})
 * - Usage tracking
 * - Enable/disable toggle
 * - Code defaults with DB overrides (activeVersion=0 means use code default)
 */
export interface IAdminSystemPrompt {
  /** Unique identifier (e.g., 'bike4mind_identity', 'sales_briefing_mode') */
  promptId: string;

  /** Display name for admin UI */
  name: string;

  /** Description of what this prompt does and when it's used */
  description: string;

  /** The actual prompt content (supports variable substitution) */
  content: string;

  /** Category for organization */
  category: string;

  /** Searchable tags */
  tags: string[];

  /** List of supported variable names for substitution (e.g., ['searchQuery', 'userName']) */
  variables: string[];

  /** Enable/disable toggle */
  enabled: boolean;

  /** Latest version number (highest version in history) */
  version: number;

  /** Active version - which version the app uses (0 = code default, 1+ = stored version) */
  activeVersion: number;

  /** Usage statistics */
  usageCount: number;
  successCount: number;
  errorCount: number;
  lastUsedAt: Date | null;

  /** Audit trail */
  createdBy: string;
  lastUpdatedBy: string;
  lastUpdatedByName: string;
}

export interface IAdminSystemPromptDocument extends IAdminSystemPrompt, IMongoDocument {}

/**
 * Categories for admin system prompts
 */
export enum AdminSystemPromptCategory {
  SYSTEM = 'system',
  ADMIN = 'admin',
  AUTOMATION = 'automation',
  VOICE = 'voice',
  OPTIHASHI = 'optihashi',
  SALES_INTELLIGENCE = 'sales_intelligence',
}

// --- Contributed system prompt categories ---
//
// An extension package adds categories here instead of to `AdminSystemPromptCategory`. Registration is a
// side effect of importing @bike4mind/server-utils' lib/systemPrompts/registerContributedSystemPromptCategories,
// which reads premiumSystemPromptCategories.generated.ts (written by apps/client/scripts/generate-premium-glue.mjs).

export interface SystemPromptCategoryContribution {
  value: string;
  label: string;
}

export interface SystemPromptCategoriesRegistration {
  registered: string[];
  /** Values a core category already uses; the core category is kept and the entry adds nothing. */
  coreCollisions: string[];
  /** Values an earlier contribution already registered; the first one is kept. */
  duplicates: string[];
  /**
   * Entries that are not objects, have a malformed value, or a label that is not one trimmed line,
   * each described by its quoted value (cut to 64 characters) or its type when it has no string value.
   */
  rejected: string[];
}

const SYSTEM_PROMPT_CATEGORY_VALUE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SYSTEM_PROMPT_CATEGORY_LABEL_MAX = 60;
// One line with no leading or trailing whitespace, no control characters, and no format characters
// (bidi overrides included) other than the zero-width joiners that Persian, Indic scripts and emoji
// sequences need. Mirrored in apps/client/scripts/generate-premium-glue.mjs; keep the two in sync.
const SYSTEM_PROMPT_CATEGORY_LABEL_RE = /^[^\s\p{Cc}\p{Zl}\p{Zp}](?:[^\p{Cc}\p{Zl}\p{Zp}]*[^\s\p{Cc}\p{Zl}\p{Zp}])?$/u;
const SYSTEM_PROMPT_CATEGORY_LABEL_FORMAT_CHAR_RE = /(?![\u200C\u200D])\p{Cf}/u;
const RESERVED_CATEGORY_VALUES = new Set(['__proto__', 'constructor', 'prototype']);
const CORE_CATEGORY_VALUES = new Set<string>(Object.values(AdminSystemPromptCategory));

const contributedCategories = new Map<string, SystemPromptCategoryContribution>();

function isUsableCategory(entry: unknown): entry is SystemPromptCategoryContribution {
  if (typeof entry !== 'object' || entry === null) return false;
  const { value, label } = entry as Partial<SystemPromptCategoryContribution>;
  return (
    typeof value === 'string' &&
    SYSTEM_PROMPT_CATEGORY_VALUE_RE.test(value) &&
    !RESERVED_CATEGORY_VALUES.has(value) &&
    typeof label === 'string' &&
    label.length <= SYSTEM_PROMPT_CATEGORY_LABEL_MAX &&
    SYSTEM_PROMPT_CATEGORY_LABEL_RE.test(label) &&
    !SYSTEM_PROMPT_CATEGORY_LABEL_FORMAT_CHAR_RE.test(label)
  );
}

function describeRejectedCategory(entry: unknown): string {
  if (entry === null) return 'null entry';
  if (typeof entry !== 'object') return `${typeof entry} entry`;
  const { value } = entry as { value?: unknown };
  if (typeof value === 'string') return JSON.stringify(value.slice(0, 64));
  return `${value === null ? 'null' : typeof value} value`;
}

/** Adds contributed categories. Never replaces a core or an already contributed one. */
export function registerSystemPromptCategories(
  entries: readonly SystemPromptCategoryContribution[]
): SystemPromptCategoriesRegistration {
  const result: SystemPromptCategoriesRegistration = {
    registered: [],
    coreCollisions: [],
    duplicates: [],
    rejected: [],
  };
  for (const entry of entries) {
    if (!isUsableCategory(entry)) {
      result.rejected.push(describeRejectedCategory(entry));
    } else if (CORE_CATEGORY_VALUES.has(entry.value)) {
      result.coreCollisions.push(entry.value);
    } else if (contributedCategories.has(entry.value)) {
      // The same module can be evaluated by more than one entrypoint; that is not a clash.
      if (contributedCategories.get(entry.value) !== entry) result.duplicates.push(entry.value);
    } else {
      contributedCategories.set(entry.value, entry);
      result.registered.push(entry.value);
    }
  }
  return result;
}

/** Contributed categories in registration order. */
export function contributedSystemPromptCategories(): SystemPromptCategoryContribution[] {
  return Array.from(contributedCategories.values());
}

/** @internal Tests only: drops every contributed category. */
export function resetContributedSystemPromptCategories(): void {
  contributedCategories.clear();
}

/**
 * Variable substitution context
 */
export interface IPromptVariables {
  [key: string]: string | number | boolean | null | undefined;
}

/**
 * Admin System Prompt History - Stores historical versions of system prompts
 *
 * Each time a prompt is updated, the previous version is saved here.
 * Enables version comparison, rollback, and audit trail.
 */
export interface IAdminSystemPromptHistory {
  /** Links to the parent prompt */
  promptId: string;

  /** Version number at time of snapshot */
  version: number;

  /** Snapshot of prompt content */
  content: string;

  /** Snapshot of metadata at this version */
  name: string;
  description: string;
  category: string;
  tags: string[];
  variables: string[];

  /** Optional reason for this version (e.g., 'Fixed tone', 'Added variable') */
  changeReason?: string;

  /** Who created this version */
  createdBy: string;
  createdByName: string;

  /** When this version was created */
  createdAt: Date;
}

export interface IAdminSystemPromptHistoryDocument extends IAdminSystemPromptHistory, IMongoDocument {}
