import { z } from 'zod';
import { BEDROCK_ANTHROPIC_PREFIX } from './claudeModelId';

const BEDROCK_PREFIX = new RegExp(`^${BEDROCK_ANTHROPIC_PREFIX}`);

/** The stored freeTierApiBlockedModels value: model ids, or patterns where `*` stands for any run of characters. */
export const FreeTierApiBlockedModelsSchema = z
  .array(
    z
      .string()
      .trim()
      .refine(entry => !/\s/.test(entry), { error: 'A model ID cannot contain spaces. Put one model ID on each line.' })
      .refine(entry => !/^\*+$/.test(entry), {
        error: 'An entry of only * would block every model. Name a model family, for example claude-opus-*.',
      })
  )
  .overwrite(entries => {
    const byLowercase = new Map<string, string>();
    for (const entry of entries) {
      const key = entry.toLowerCase();
      if (entry && !byLowercase.has(key)) byLowercase.set(key, entry);
    }
    return [...byLowercase.values()];
  });

/** Matches the whole text, splitting on `*` so nothing an admin types is ever read as a regex. */
function matchesWildcard(text: string, pattern: string): boolean {
  const [first, ...rest] = pattern.split('*');
  const last = rest.pop();
  if (last === undefined) return text === pattern;
  if (!text.startsWith(first)) return false;
  let position = first.length;
  for (const part of rest) {
    const found = text.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return text.length - last.length >= position && text.endsWith(last);
}

/** Whether one entry covers the model, ignoring case, with or without the id's Bedrock prefix. */
export function matchesBlockedModelEntry(modelId: string, entry: string): boolean {
  const id = modelId.toLowerCase();
  const pattern = entry.trim().toLowerCase();
  if (!pattern) return false;
  return matchesWildcard(id, pattern) || matchesWildcard(id.replace(BEDROCK_PREFIX, ''), pattern);
}

/** Shared by the admission check and the admin preview, so the preview shows what is enforced. */
export function isFreeTierApiBlockedModel(modelId: string, entries: readonly string[]): boolean {
  return entries.some(entry => matchesBlockedModelEntry(modelId, entry));
}
