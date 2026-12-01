import { ChatModels, type IFabFileDocument, type IMessage, type InferTaxonomyResponse } from '@bike4mind/common';
import { withMeteredCompletion, type CompletionUsage, type MeteredCompletion } from '@bike4mind/services';
import OpenAI from 'openai';
import { Logger } from '@bike4mind/observability';

/**
 * One sampled file, enough signal for the model to infer a taxonomy from: path/name/size/type
 * plus an optional short text preview. Shared shape between the (removed) pre-upload client
 * sampler and the post-upload background job, which rebuilds this from persisted
 * FabFile records instead of in-browser File objects.
 */
export interface TaxonomyFolderEntry {
  relativePath: string;
  fileName: string;
  fileSize: number;
  mimeType?: string;
  contentSample?: string;
}

/** The fallback shape for a malformed/unparseable model response (never for a genuine API-call
 * failure - see `runTaxonomyInference`'s doc comment for that distinction), so a caller can
 * always proceed with folder-only tags when the model didn't cooperate with the schema. */
export const emptyTaxonomyResponse = (existingPrefix?: string): InferTaxonomyResponse => ({
  suggestedPrefix: existingPrefix ?? '',
  suggestedName: '',
  categories: [],
  fileAssignments: [],
});

const SYSTEM_PROMPT = `You are a data organization expert. Given a folder tree with file names, sizes, and optional content samples, suggest a tag taxonomy for organizing these files into a searchable knowledge base.

Your response must be valid JSON with this exact structure:
{
  "suggestedPrefix": "acme:",
  "suggestedName": "Acme Corp Knowledge Base",
  "categories": [
    {
      "tagName": "acme:type:contract",
      "description": "Legal contracts and agreements",
      "confidence": 0.95,
      "matchingFolders": ["contracts", "legal/agreements"]
    }
  ],
  "fileAssignments": [
    {
      "relativePath": "contracts/2024/vendor-agreement.pdf",
      "suggestedTags": [
        { "name": "acme:type:contract", "strength": 0.9 },
        { "name": "acme:year:2024", "strength": 1.0 }
      ]
    }
  ]
}

Guidelines:
- The prefix should be short (2-8 chars), lowercase, derived from the apparent domain/company
- Tag names use colon-separated hierarchies: prefix:dimension:value (e.g. "acme:type:report", "acme:topic:finance")
- Common dimensions: type, topic, department, year, status, audience
- Confidence scores: 0.90-1.0 for clear patterns, 0.75-0.89 for likely patterns, 0.70-0.74 for speculative
- Strength scores for file assignments: 0.7-1.0 based on how well the file matches the tag
- Group related concepts (don't create too many tags - aim for 5-20 categories)
- Use folder structure as a strong signal for taxonomy
- If content samples are provided, use them to improve tag accuracy
- Assign 1-3 tags per file in fileAssignments (only include sampled files)`;

/**
 * Sample already-uploaded FabFiles into the folder-tree shape the inference prompt wants:
 * up to `maxPerFolder` per folder, `maxTotal` overall, so a huge ingest doesn't blow the
 * prompt budget. Mirrors the client wizard's old, now-removed stratified sampleFiles, now
 * server-side since files are analyzed post-upload. Shared by the automatic post-upload job
 * and the manual re-analyze endpoint so both sample identically.
 */
export function sampleFabFilesForTaxonomy(
  files: IFabFileDocument[],
  maxPerFolder = 5,
  maxTotal = 50
): TaxonomyFolderEntry[] {
  const byFolder = new Map<string, IFabFileDocument[]>();
  for (const f of files) {
    const parts = (f.relativePath ?? f.fileName).split('/');
    const folderPath = parts.slice(0, -1).join('/') || '/';
    const group = byFolder.get(folderPath) || [];
    group.push(f);
    byFolder.set(folderPath, group);
  }

  const sampled: IFabFileDocument[] = [];
  for (const [, group] of byFolder) {
    sampled.push(...group.slice(0, maxPerFolder));
    if (sampled.length >= maxTotal) break;
  }

  return sampled.slice(0, maxTotal).map(f => ({
    relativePath: f.relativePath ?? f.fileName,
    fileName: f.fileName,
    fileSize: f.fileSize ?? 0,
    mimeType: f.mimeType,
  }));
}

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
};

/**
 * Call the LLM to infer a tag taxonomy from a sampled folder tree.
 *
 * THROWS on a genuine API-call failure (auth/rate-limit/server error, network failure) - that
 * is a real, curable problem the caller should surface as a failure, not silently swallow.
 * Never throws for a malformed/unparseable RESPONSE (blank content, invalid JSON, missing
 * `categories`) - that degrades to `emptyTaxonomyResponse` so a caller can always proceed with
 * folder-only tags, since a model that returned *something* just didn't cooperate with the
 * schema, which isn't the same class of problem as the call itself failing. The caller
 * resolves/owns the API key (both the auto post-upload job and a manual re-analyze share this
 * one call site).
 */
export async function runTaxonomyInference(
  openaiApiKey: string,
  folderTree: TaxonomyFolderEntry[],
  options?: {
    existingPrefix?: string;
    context?: string;
    /** Reserves the call's credits before the provider is called (see analyzeBatchTaxonomy). */
    reserve?: (messages: IMessage[], maxTokens: number) => Promise<MeteredCompletion>;
  }
): Promise<InferTaxonomyResponse> {
  const openai = new OpenAI({ apiKey: openaiApiKey });

  const folderStructure = folderTree
    .map(entry => {
      let line = `${entry.relativePath} (${formatSize(entry.fileSize)}`;
      if (entry.mimeType) line += `, ${entry.mimeType}`;
      line += ')';
      if (entry.contentSample) {
        line += `\n  Content preview: "${entry.contentSample.slice(0, 200)}"`;
      }
      return line;
    })
    .join('\n');

  let userPrompt = `Analyze this folder structure and suggest a tag taxonomy:\n\n${folderStructure}`;

  if (options?.existingPrefix) {
    userPrompt += `\n\nThe user has an existing tag prefix: "${options.existingPrefix}". Use this prefix for all tags.`;
  }

  if (options?.context) {
    userPrompt += `\n\nAdditional context from the user: "${options.context}"`;
  }

  userPrompt += `\n\nTotal files in folder tree sample: ${folderTree.length}`;

  // Not wrapped in try/catch: a failure here (auth/rate-limit/server/network) is a genuine
  // API-call problem, not a response-format one, and is left to propagate so the caller can
  // treat it as a real failure instead of silently getting an empty "success."
  const messages: IMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userPrompt },
  ];
  const maxTokens = 4000;
  const usage: CompletionUsage = {};
  const metered = await options?.reserve?.(messages, maxTokens);
  const completion = await withMeteredCompletion(metered, usage, async () => {
    const result = await openai.chat.completions.create({
      // Must match the model analyzeBatchTaxonomy meters. A reasoning model: no temperature, and
      // max_completion_tokens covers its reasoning as well as the reply.
      model: ChatModels.GPT6_LUNA,
      messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
      response_format: { type: 'json_object' },
      reasoning_effort: 'low',
      max_completion_tokens: maxTokens,
      store: false,
    });
    usage.inputTokens = result.usage?.prompt_tokens;
    usage.outputTokens = result.usage?.completion_tokens;
    return result;
  });

  // `?.` all the way through `choices`, not just its elements: a 200 response with a
  // malformed body (no `choices` array) is a response-format problem, not an API-call
  // failure, so it belongs in the same "degrade to empty" bucket as blank/unparseable content.
  const rawContent = completion.choices?.[0]?.message?.content;
  if (!rawContent || completion.choices?.[0]?.finish_reason === 'length') {
    Logger.warn('Taxonomy inference returned no usable content', {
      model: ChatModels.GPT6_LUNA,
      finishReason: completion.choices?.[0]?.finish_reason,
    });
  }
  if (!rawContent) return emptyTaxonomyResponse(options?.existingPrefix);

  try {
    const parsed = JSON.parse(rawContent) as InferTaxonomyResponse;

    // Validate structure minimally - degrade to empty rather than failing the caller. Only
    // `categories` gates the result: `suggestedPrefix` is never read downstream (the lake's
    // already-fixed prefix is what's actually used, see the caller), so a model that omits it
    // gets a sane default instead of losing an otherwise-valid taxonomy over an unused field.
    if (!parsed.categories || !Array.isArray(parsed.categories)) {
      return emptyTaxonomyResponse(options?.existingPrefix);
    }

    // `typeof` guard, not just truthiness: `parsed` is an unchecked cast from untrusted JSON,
    // so an off-schema value (e.g. a number) must default rather than throw out of
    // `.endsWith` - a crash here would wipe the already-validated `categories` above via the
    // outer catch, exactly the "one bad field loses the whole result" bug this fix closes.
    if (typeof parsed.suggestedPrefix !== 'string' || !parsed.suggestedPrefix) {
      parsed.suggestedPrefix = options?.existingPrefix ?? '';
    } else if (!parsed.suggestedPrefix.endsWith(':')) {
      parsed.suggestedPrefix += ':';
    }

    return parsed;
  } catch (error) {
    Logger.warn('Taxonomy inference response was malformed; returning empty taxonomy (non-blocking)', { error });
    return emptyTaxonomyResponse(options?.existingPrefix);
  }
}
