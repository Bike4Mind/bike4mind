/**
 * AI-powered changelog generation using AWS Bedrock
 */

import { AnthropicBedrockBackend } from '@bike4mind/llm-adapters';
import { ChatModels } from '@bike4mind/common';
import { getPRWithCommits } from './utils/githubApi';

/** Room for MAX_ITEMS_PER_SECTION in every section; a response that hits it is cut off mid-JSON and unusable. */
const MAX_OUTPUT_TOKENS = 8000;
/** Keeps the response size independent of how many PRs a release covers. */
const MAX_ITEMS_PER_SECTION = 12;
const SQUASH_SUFFIX = /\s*\(#(\d+)\)\s*$/;

interface GitHubCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
}

interface ChangelogSection {
  type: 'features' | 'fixes' | 'performance' | 'internal' | 'hotfix';
  items: string[];
}

interface Changelog {
  title: string;
  sections: ChangelogSection[];
  briefSummary: string[];
  metadata: {
    commitCount: number;
    prNumber: number | null;
    prNumbers: number[]; // All PR numbers included in this release
    deployedAt: string;
    deployNumber: number;
  };
  /** One line on why the changelog was built from commit messages instead of by the AI; null when the AI wrote it. */
  aiFallbackReason: string | null;
}

interface ParsedCommit {
  type: string;
  scope?: string;
  subject: string;
  isBreaking: boolean;
  rawMessage: string;
}

interface PRGroup {
  prNumber: number;
  prTitle: string;
  commits: GitHubCommit[];
}

interface CommitGroups {
  prGroups: PRGroup[];
  standaloneCommits: GitHubCommit[];
}

/**
 * Parse conventional commit format
 * Examples:
 *   feat(client): add user auth modal
 *   fix: resolve spinner issue
 *   perf(server)!: optimize database queries
 */
export function parseConventionalCommit(message: string): ParsedCommit {
  // Remove merge commit noise
  const firstLine = message.split('\n')[0].trim();

  // Match: type(scope)?: subject or type?: subject
  const match = firstLine.match(/^(\w+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/);

  if (!match) {
    return {
      type: 'other',
      subject: firstLine,
      isBreaking: false,
      rawMessage: message,
    };
  }

  const [, type, scope, breaking, subject] = match;

  return {
    type: type.toLowerCase(),
    scope,
    subject,
    isBreaking: !!breaking,
    rawMessage: message,
  };
}

/**
 * Extract the PR number a commit belongs to.
 *
 * Only the SUBJECT (first line) is inspected, and only the two canonical forms
 * GitHub writes when a PR lands are matched:
 *   - Merge-commit workflow:  "Merge pull request #N from ..."
 *   - Squash-merge workflow:  "feat(x): thing (#N)"  (trailing "(#N)" suffix)
 *
 * Anything in the commit BODY is deliberately ignored. Bodies carry issue,
 * epic, and prose references ("Closes #627", "epic #41 - Phase B.1", "ranked
 * #1") that are NOT the PR this commit shipped under - scraping them polluted
 * the release "Pull Requests" list with issues/epics/arbitrary numbers. The old
 * whitespace-anchored regex also silently MISSED the "(#N)" squash suffix (the
 * char before "#" is "(", not whitespace), dropping real PRs. Matching only the
 * trailing "(#N)" group also ignores an inner "(epic #41)" earlier in a subject.
 *
 * Exported for testing.
 */
export function extractPRNumber(message: string): number | null {
  return extractMergedPRNumber(message) ?? extractSquashedPRNumber(message);
}

function extractMergedPRNumber(message: string): number | null {
  const match = message.match(/^Merge pull request #(\d+)/i);
  return match ? parseInt(match[1], 10) : null;
}

function extractSquashedPRNumber(message: string): number | null {
  const match = message.split('\n')[0].match(SQUASH_SUFFIX);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Extract the set of PR numbers shipped by a list of commits, sorted ascending.
 */
function extractPRNumbers(commits: GitHubCommit[]): number[] {
  const prNumbers = new Set<number>();

  for (const commit of commits) {
    const prNumber = extractPRNumber(commit.message);
    if (prNumber !== null) {
      prNumbers.add(prNumber);
    }
  }

  return Array.from(prNumbers).sort((a, b) => a - b);
}

/**
 * Filter out noise commits (merges, trivial changes)
 */
function filterMeaningfulCommits(commits: GitHubCommit[]): GitHubCommit[] {
  return commits.filter(commit => {
    const msg = commit.message.toLowerCase();

    // Filter out merge commits
    if (msg.startsWith('merge ')) return false;

    // Filter out automated commits
    if (msg.includes('[skip ci]') || msg.includes('[ci skip]')) return false;

    return true;
  });
}

/**
 * Group commits by the PR they shipped in. A squash commit names its PR in the subject. Only a PR landed as a
 * merge commit needs a GitHub read, because its own commits carry no PR number.
 */
async function groupCommitsByPR(commits: GitHubCommit[], allCommits: GitHubCommit[]): Promise<CommitGroups> {
  const mergedPRNumbers = [...new Set(allCommits.map(c => extractMergedPRNumber(c.message)))].filter(n => n !== null);

  if (mergedPRNumbers.length > 0) {
    console.log(`📥 Fetching commits for ${mergedPRNumbers.length} PRs landed as merge commits...`);
  }

  const shaToPRMap = new Map<string, { prNumber: number; prTitle: string }>();
  await Promise.all(
    mergedPRNumbers.map(async prNumber => {
      const pr = await getPRWithCommits(prNumber);
      pr?.commitShas.forEach(sha => shaToPRMap.set(sha, { prNumber, prTitle: pr.title }));
    })
  );

  const prGroupsMap = new Map<number, PRGroup>();
  const standaloneCommits: GitHubCommit[] = [];

  for (const commit of commits) {
    const squashedPRNumber = extractSquashedPRNumber(commit.message);
    const prInfo =
      squashedPRNumber !== null
        ? { prNumber: squashedPRNumber, prTitle: commit.message.split('\n')[0].replace(SQUASH_SUFFIX, '') }
        : shaToPRMap.get(commit.sha);

    if (!prInfo) {
      standaloneCommits.push(commit);
      continue;
    }

    const group = prGroupsMap.get(prInfo.prNumber);
    if (group) {
      group.commits.push(commit);
    } else {
      prGroupsMap.set(prInfo.prNumber, { ...prInfo, commits: [commit] });
    }
  }

  // Convert to array and sort by PR number (descending - newest first)
  const prGroups = Array.from(prGroupsMap.values()).sort((a, b) => b.prNumber - a.prNumber);

  return {
    prGroups,
    standaloneCommits,
  };
}

/**
 * Generate changelog prompt for AI
 */
function createChangelogPrompt(commitGroups: CommitGroups): string {
  const sections: string[] = [];

  // Format PR groups
  for (const prGroup of commitGroups.prGroups) {
    if (prGroup.commits.length === 1) {
      sections.push(`PR #${prGroup.prNumber}: ${prGroup.prTitle}`);
      continue;
    }

    const commitMessages = prGroup.commits.map(c => `    - ${c.message.split('\n')[0]}`).join('\n');

    sections.push(
      `PR #${prGroup.prNumber}: ${prGroup.prTitle}\n  Commits (${prGroup.commits.length}):\n${commitMessages}`
    );
  }

  // Format standalone commits
  if (commitGroups.standaloneCommits.length > 0) {
    const standaloneList = commitGroups.standaloneCommits
      .map(c => {
        const date = new Date(c.date).toLocaleDateString();
        return `  - ${c.message.split('\n')[0]} (${c.author}, ${date})`;
      })
      .join('\n');

    sections.push(`Standalone commits (${commitGroups.standaloneCommits.length}):\n${standaloneList}`);
  }

  const commitList = sections.join('\n\n');

  return `You are a professional technical writer creating a changelog for a production deployment.

Here are the commits since the last release, grouped by pull request:

${commitList}

Generate a concise, user-focused changelog with these sections:
1. Features (🎯) - New capabilities and enhancements
2. Bug Fixes (🐛) - Issues resolved
3. Performance (⚡) - Speed and efficiency improvements
4. Internal (🔧) - Technical changes (only if significant and user-relevant)

Guidelines:
- Prioritize user-facing changes over internal refactors
- Use clear, non-technical language when possible
- Each item should be concise (1 line), action-oriented, and in past tense
- List at most ${MAX_ITEMS_PER_SECTION} items per section, most important first. Combine related changes into one item and leave out the least important
- Omit trivial changes like typos, code formatting, or minor internal refactors
- If a change is a hotfix, mark it as such
- Create a title that summarizes the main theme of this release
- Identify the top 3-5 most important changes for a brief summary

Return ONLY a valid JSON object in this exact format (no markdown, no code blocks):
{
  "title": "Short descriptive title (3-7 words)",
  "sections": [
    {
      "type": "features",
      "items": ["Added user authentication with social login", "Implemented real-time progress tracking"]
    },
    {
      "type": "fixes",
      "items": ["Resolved infinite spinner on session end"]
    },
    {
      "type": "performance",
      "items": ["Enabled full static generation for 15% faster page loads"]
    },
    {
      "type": "internal",
      "items": ["Refactored database connection pooling"]
    }
  ],
  "briefSummary": [
    "Added user authentication with social login",
    "Resolved infinite spinner bug",
    "Enabled full static generation for faster loads"
  ]
}`;
}

const SECTION_NOUNS: Record<ChangelogSection['type'], [singular: string, plural: string]> = {
  features: ['feature', 'features'],
  fixes: ['fix', 'fixes'],
  performance: ['performance improvement', 'performance improvements'],
  internal: ['internal change', 'internal changes'],
  hotfix: ['hotfix', 'hotfixes'],
};

function capitalizeFirst(text: string): string {
  return text.length ? text[0].toUpperCase() + text.slice(1) : text;
}

function joinWithAnd(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

/**
 * Build a descriptive release title from parsed sections, for when the AI
 * generator is unavailable. A single change becomes its own subject (e.g.
 * "Add settlement view to admin usage-margin endpoint"); multiple changes become
 * a count summary ("3 features and 2 fixes"). Only degrades to the generic
 * "Production Release" when nothing categorizable is left. Exported for testing.
 */
export function buildFallbackTitle(sections: ChangelogSection[]): string {
  const withItems = sections.filter(s => s.items.length > 0);
  const total = withItems.reduce((n, s) => n + s.items.length, 0);

  if (total === 0) return 'Production Release';
  if (total === 1) return capitalizeFirst(withItems.flatMap(s => s.items)[0]);

  const parts = withItems.map(s => {
    const [singular, plural] = SECTION_NOUNS[s.type];
    return `${s.items.length} ${s.items.length === 1 ? singular : plural}`;
  });
  return capitalizeFirst(joinWithAnd(parts));
}

/**
 * Generate fallback changelog if AI fails
 */
function generateFallbackChangelog(commits: GitHubCommit[], prNumbers: number[], reason: string): Changelog {
  // Annotations and step outputs are one line each, and a provider error can span several.
  const aiFallbackReason = reason.replace(/\s+/g, ' ').trim();
  // The annotation surfaces in the run summary; the release itself still goes out.
  console.log(`::warning::AI changelog unavailable, using the commit-message fallback: ${aiFallbackReason}`);
  const parsed = commits.map(c => parseConventionalCommit(c.message));

  const sections: ChangelogSection[] = [
    {
      type: 'features' as const,
      items: parsed.filter(c => c.type === 'feat').map(c => c.subject),
    },
    {
      type: 'fixes' as const,
      items: parsed.filter(c => c.type === 'fix').map(c => c.subject),
    },
    {
      type: 'performance' as const,
      items: parsed.filter(c => c.type === 'perf').map(c => c.subject),
    },
    {
      type: 'internal' as const,
      items: parsed
        .filter(c => c.type === 'refactor' || c.type === 'chore' || c.type === 'docs' || c.type === 'test')
        .map(c => c.subject),
    },
  ].filter(section => section.items.length > 0);

  // Create brief summary from top items
  const briefSummary: string[] = [];
  for (const section of sections) {
    briefSummary.push(...section.items.slice(0, 2));
    if (briefSummary.length >= 5) break;
  }

  return {
    title: buildFallbackTitle(sections),
    sections,
    briefSummary: briefSummary.slice(0, 5),
    metadata: {
      commitCount: commits.length,
      prNumber: null,
      prNumbers,
      deployedAt: new Date().toISOString(),
      deployNumber: 1,
    },
    aiFallbackReason,
  };
}

/**
 * Generate changelog using AI (Bedrock via OperationsModelService)
 */
export async function generateChangelog(
  commits: GitHubCommit[],
  metadata: {
    prNumber: number | null;
    deployNumber: number;
  }
): Promise<Changelog> {
  // Extract PR numbers from all commits (before filtering)
  const prNumbers = extractPRNumbers(commits);

  // Filter out noise
  const meaningful = filterMeaningfulCommits(commits);

  if (meaningful.length === 0) {
    console.warn('⚠️  No meaningful commits found');
    return {
      title: 'Minor Updates',
      sections: [],
      briefSummary: ['Minor updates and maintenance'],
      metadata: {
        commitCount: 0,
        prNumber: metadata.prNumber,
        prNumbers,
        deployedAt: new Date().toISOString(),
        deployNumber: metadata.deployNumber,
      },
      aiFallbackReason: null,
    };
  }

  console.log(`📝 Generating changelog for ${meaningful.length} commits using AI...`);
  if (prNumbers.length > 0) {
    console.log(`   Found ${prNumbers.length} PR(s): #${prNumbers.join(', #')}`);
  }

  // Group commits by PR (pass all commits for PR extraction, meaningful for grouping)
  const commitGroups = await groupCommitsByPR(meaningful, commits);

  console.log(
    `   Grouped into ${commitGroups.prGroups.length} PRs and ${commitGroups.standaloneCommits.length} standalone commits\n`
  );

  try {
    const prompt = createChangelogPrompt(commitGroups);

    // Use existing AnthropicBedrockBackend from @bike4mind/utils
    const backend = new AnthropicBedrockBackend({ region: 'us-east-2' });
    const modelId = ChatModels.CLAUDE_5_5_SONNET_BEDROCK;

    let result = '';
    let stopReason: string | undefined;
    await backend.complete(
      modelId,
      [{ role: 'user', content: prompt }],
      { maxTokens: MAX_OUTPUT_TOKENS, stream: true },
      async (chunks, info) => {
        result += chunks.filter(Boolean).join('');
        stopReason = info?.stopReason ?? stopReason;
      }
    );

    if (stopReason === 'max_tokens') {
      console.error('❌ AI response was cut off:', result);
      const reason = `AI response was cut off at the ${MAX_OUTPUT_TOKENS}-token output limit`;
      return generateFallbackChangelog(meaningful, prNumbers, reason);
    }

    // Parse AI response
    const trimmed = result.trim();

    // Remove markdown code blocks if present
    const cleaned = trimmed.replace(/^```json?\n?/, '').replace(/\n?```$/, '');

    let parsed: {
      title: string;
      sections: ChangelogSection[];
      briefSummary: string[];
    };

    try {
      parsed = JSON.parse(cleaned);
    } catch (parseError) {
      console.error('❌ Failed to parse AI response:', parseError);
      console.error('AI response:', cleaned);
      console.log('⚠️  Falling back to conventional commit parsing');
      return generateFallbackChangelog(meaningful, prNumbers, 'AI response was not valid JSON');
    }

    // Validate response structure
    if (!parsed.title || !parsed.sections || !parsed.briefSummary) {
      console.error('❌ Invalid AI response structure:', parsed);
      console.log('⚠️  Falling back to conventional commit parsing');
      return generateFallbackChangelog(meaningful, prNumbers, 'AI response had an unexpected structure');
    }

    console.log('✅ Changelog generated successfully');

    return {
      title: parsed.title,
      sections: parsed.sections,
      briefSummary: parsed.briefSummary,
      metadata: {
        commitCount: meaningful.length,
        prNumber: metadata.prNumber,
        prNumbers,
        deployedAt: new Date().toISOString(),
        deployNumber: metadata.deployNumber,
      },
      aiFallbackReason: null,
    };
  } catch (error) {
    console.error('❌ AI changelog generation failed:', error);
    console.log('⚠️  Falling back to conventional commit parsing');
    return generateFallbackChangelog(meaningful, prNumbers, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Format changelog as GitHub Release markdown
 */
export function formatChangelogMarkdown(changelog: Changelog): string {
  let markdown = '';

  // Add sections
  for (const section of changelog.sections) {
    if (section.items.length === 0) continue;

    const headers = {
      features: '## 🎯 Features',
      fixes: '## 🐛 Bug Fixes',
      performance: '## ⚡ Performance',
      internal: '## 🔧 Internal',
      hotfix: '## 🔥 Hotfixes',
    };

    markdown += `${headers[section.type]}\n`;
    for (const item of section.items) {
      markdown += `- ${item}\n`;
    }
    markdown += '\n';
  }

  // Add metadata
  const { commitCount, prNumber, prNumbers, deployedAt } = changelog.metadata;
  const timestamp = new Date(deployedAt).toISOString().replace('T', ' ').split('.')[0] + ' UTC';

  const metadataLine = [
    `**Deployed**: ${timestamp}`,
    `**Commits**: ${commitCount}`,
    prNumber ? `**PR**: #${prNumber}` : null,
  ]
    .filter(Boolean)
    .join(' | ');

  markdown += `---\n${metadataLine}\n`;

  // Add PR list if there are multiple PRs
  if (prNumbers.length > 0) {
    markdown += '\n**Pull Requests**: ';
    markdown += prNumbers.map(pr => `#${pr}`).join(', ');
    markdown += '\n';
  }

  return markdown.trim();
}
