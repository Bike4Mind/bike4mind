import type {
  LegacyResearchRunLevers,
  ResearchItemRule,
  ResearchRunLevers,
  ResearchSource,
  ResearchUnlistedSources,
} from '../types/entities/DataLakeResearchTypes';
import {
  RESEARCH_DOMAIN_LIST_MAX,
  RESEARCH_ITEM_RULE_ACTIONS,
  RESEARCH_ITEM_RULE_CONDITION_MAX_CHARS,
  RESEARCH_ITEM_RULES_MAX,
  RESEARCH_MAX_AUTO_ADMITS_DEFAULT,
  RESEARCH_UNLISTED_SOURCES,
} from '../types/entities/DataLakeResearchTypes';

/**
 * Shared by the research-config repository (read path), the service normalizer and the run
 * executor. Pure functions only: this package is the one both the repository and the service can import.
 */

/** Trim, dedupe, drop empties and cap the length of a user-supplied string list. */
export const boundedStringList = (values: readonly unknown[] | undefined, max: number): string[] =>
  Array.from(
    new Set(
      (values ?? [])
        .filter((value): value is string => typeof value === 'string')
        .map(value => value.trim())
        .filter(value => value.length > 0)
    )
  ).slice(0, max);

/**
 * Drop a leading `www.`, but only when a registrable name remains, so `www.com` never widens to all
 * of `com`. `hostMatchesDomain` already covers subdomains, so the bare domain is what a manager
 * means by `www.example.com`.
 */
export const stripWww = (hostname: string): string => {
  const rest = hostname.replace(/^www\./, '');
  return rest.includes('.') ? rest : hostname;
};

/**
 * Two or more dot-separated LDH labels; an IDN has already been punycoded to `xn--` by the URL parser.
 * An inner underscore is allowed because real source hosts use it and the URL parser accepts it. A
 * single label is refused: a bare word like `reuters` can never match a public result's host.
 */
const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9_-]*[a-z0-9])?)+$/;

/**
 * Reduce one free-text list entry to the hostname the source filter compares against, or '' when it
 * cannot be one. The field arrives as a mix of `example.net`, `*.example.net`, `https://example.net/blog`
 * and pasted URLs with a port or trailing dot. One `new URL` drops scheme, credentials, port, path and
 * query, lowercases the host and punycodes an IDN; the trailing root dot is stripped to meet
 * `sourceHostname` on the other side.
 */
export const normalizeDomainEntry = (value: string): string => {
  const bare = value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^[*.]+/, '');
  if (!bare) return '';
  try {
    const hostname = new URL(`https://${bare}`).hostname.replace(/\.$/, '');
    // WHATWG URL percent-encodes a space (and some other characters) in the host instead of throwing,
    // so validity has to be checked on the parsed hostname.
    return HOSTNAME_PATTERN.test(hostname) ? stripWww(hostname) : '';
  } catch {
    return '';
  }
};

/**
 * Suffix match on LABEL boundaries, not on raw string suffix. `evil-example.com`.endsWith(
 * 'example.com') is true and must not match: a deny list that a lookalike domain slips past is
 * worse than no deny list, because it is trusted.
 */
export function hostMatchesDomain(hostname: string, domain: string): boolean {
  if (!domain) return false;
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export const normalizeDomainList = (values: readonly unknown[] | undefined): string[] =>
  boundedStringList(
    boundedStringList(values, RESEARCH_DOMAIN_LIST_MAX).map(normalizeDomainEntry),
    RESEARCH_DOMAIN_LIST_MAX
  );

export const isResearchUnlistedSources = (value: unknown): value is ResearchUnlistedSources =>
  typeof value === 'string' && (RESEARCH_UNLISTED_SOURCES as readonly string[]).includes(value);

/** Set equality: a reordered or duplicated list is the same list. */
export const isSameDomainSet = (a: readonly string[], b: readonly string[]): boolean => {
  const setA = new Set(a);
  const setB = new Set(b);
  return setA.size === setB.size && [...setA].every(value => setB.has(value));
};

// Line breaks become spaces before stripping, because \p{Cc} also contains them.
const RULE_LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
const RULE_STRIPPED_CHARS =
  /[\p{Cc}\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB\u2800]|[\u{13430}-\u{1343F}]|\u{16FE4}/gu;

/**
 * A rule condition as it is stored and counted: line breaks become spaces, control and
 * default-ignorable characters (zero-width, bidi, soft hyphen, variation selectors, tags, fillers,
 * interlinear annotation, Egyptian format controls), the braille blank and the Khitan filler are
 * removed, the text is NFC-normalized so composed and decomposed accents match, whitespace runs
 * collapse, then trimmed. Strips ZWJ, so emoji ZWJ sequences split into their parts.
 */
export const cleanResearchItemRuleCondition = (condition: string): string =>
  condition
    .replace(RULE_LINE_BREAKS, ' ')
    .replace(RULE_STRIPPED_CHARS, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();

/** The one identity of a rule: cleaned, case-folded condition plus action. Normalizer, fingerprint and equality all use it. */
export const researchItemRuleKey = (rule: ResearchItemRule): string =>
  `${rule.action}\u0000${cleanResearchItemRuleCondition(rule.condition).toLowerCase().normalize('NFC')}`;

const isResearchItemRuleAction = (value: unknown): value is ResearchItemRule['action'] =>
  typeof value === 'string' && (RESEARCH_ITEM_RULE_ACTIONS as readonly string[]).includes(value);

/** Clean, drop empty conditions and unknown actions, dedupe on the canonical key. No clamping. */
export const canonicalItemRules = (values: readonly unknown[] | undefined): ResearchItemRule[] => {
  const seen = new Set<string>();
  const rules: ResearchItemRule[] = [];
  for (const value of values ?? []) {
    if (typeof value !== 'object' || value === null) continue;
    const { condition, action } = value as { condition?: unknown; action?: unknown };
    if (typeof condition !== 'string' || !isResearchItemRuleAction(action)) continue;
    const rule = { condition: cleanResearchItemRuleCondition(condition), action };
    if (!rule.condition) continue;
    const key = researchItemRuleKey(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(rule);
  }
  return rules;
};

/** The stored-data backstop: `canonicalItemRules`, then clamped to the count and length limits. */
export const normalizeItemRules = (values: readonly unknown[] | undefined): ResearchItemRule[] =>
  canonicalItemRules(values)
    .slice(0, RESEARCH_ITEM_RULES_MAX)
    .map(rule => ({ ...rule, condition: rule.condition.slice(0, RESEARCH_ITEM_RULE_CONDITION_MAX_CHARS) }));

type TierFields = Pick<ResearchRunLevers, 'trustedDomains' | 'reviewDomains' | 'unlistedSources'>;

/**
 * The `allowedDomains` an old reader needs to keep today's behavior: the listed sites when other
 * sites are ignored, nothing (unrestricted) when they go to review.
 */
export const deriveLegacyAllowedDomains = (levers: TierFields): string[] =>
  levers.unlistedSources === 'drop' ? Array.from(new Set([...levers.trustedDomains, ...levers.reviewDomains])) : [];

type Upgraded<T extends LegacyResearchRunLevers> = Omit<
  T,
  keyof TierFields | 'allowedDomains' | 'autoAdmitTrusted' | 'maxAutoAdmits' | 'source' | 'feedUrl' | 'itemRules'
> &
  TierFields & {
    allowedDomains: string[];
    autoAdmitTrusted: boolean;
    maxAutoAdmits: number;
    source: ResearchSource;
    feedUrl: string | null;
    itemRules: ResearchItemRule[];
  };

/**
 * Brings any stored lever shape to the tiered one. A pure field remap: it never normalizes, and it
 * judges emptiness on the raw list (every stored list has already been through the normalizer).
 *
 * - Legacy (no valid `unlistedSources`): a non-empty `allowedDomains` becomes the review list with
 *   other sites dropped; an empty one means other sites go to review.
 * - Auto-admit levers absent (a config or run snapshot saved before they existed) read as off, with
 *   the default cap.
 * - Mismatch (valid `unlistedSources`, but `allowedDomains` differs from what the tiers derive): code
 *   that predates the tiers wrote it, so its value wins.
 */
export function upgradeLegacyResearchLevers<T extends LegacyResearchRunLevers>(levers: T): Upgraded<T> {
  const autoAdmit = {
    autoAdmitTrusted: levers.autoAdmitTrusted ?? false,
    maxAutoAdmits: levers.maxAutoAdmits ?? RESEARCH_MAX_AUTO_ADMITS_DEFAULT,
    source: levers.source === 'feed' ? ('feed' as const) : ('search' as const),
    feedUrl: levers.feedUrl ?? null,
    itemRules: levers.itemRules ?? [],
  };
  const trusted = levers.trustedDomains ?? [];
  const allowed = levers.allowedDomains ?? [];

  if (!isResearchUnlistedSources(levers.unlistedSources)) {
    const drop = allowed.length > 0;
    return {
      ...levers,
      ...autoAdmit,
      trustedDomains: trusted,
      reviewDomains: drop ? allowed : [],
      unlistedSources: drop ? 'drop' : 'review',
      allowedDomains: drop ? Array.from(new Set([...trusted, ...allowed])) : [],
    };
  }

  const tiers: TierFields = {
    trustedDomains: trusted,
    reviewDomains: levers.reviewDomains ?? [],
    unlistedSources: levers.unlistedSources,
  };
  const derived = deriveLegacyAllowedDomains(tiers);
  if (levers.allowedDomains === undefined || isSameDomainSet(allowed, derived)) {
    return { ...levers, ...autoAdmit, ...tiers, allowedDomains: derived };
  }

  const next: TierFields =
    allowed.length > 0
      ? { ...tiers, reviewDomains: allowed, unlistedSources: 'drop' }
      : { ...tiers, unlistedSources: 'review' };
  return { ...levers, ...autoAdmit, ...next, allowedDomains: deriveLegacyAllowedDomains(next) };
}
