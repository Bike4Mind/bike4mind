import type React from 'react';
import type { IChatHistoryItem } from '@bike4mind/common';
import type { ResearchModeConfiguration } from '../../types/ResearchMode';

export type ResearchModeResult = NonNullable<IChatHistoryItem['researchModeResults']>[number];
export type ResultStatus = 'done' | 'running' | 'stopped';

export interface ResultName {
  config?: ResearchModeConfiguration;
  /** Absent only for a result saved before results named their model, whose config is gone too. */
  model?: string;
  /** The settings the result ran with (see parametersForResult). */
  parameters?: ResearchModeConfiguration['parameters'];
  /** The model's display name, else `Model N`. */
  title: string;
  /** A custom label that differs from the model, and whatever tells duplicate models apart. */
  detail?: string;
  /** Title and detail as one line, for text surfaces (copy, export, toasts). */
  name: string;
}

export interface ResultEntry extends ResultName {
  index: number;
  configId: string;
  result: ResearchModeResult;
  status: ResultStatus;
  text: string;
}

const PARAMETER_TAGS = [
  ['temperature', 'T'],
  ['maxTokens', 'Max'],
  ['topP', 'Top P'],
  ['presencePenalty', 'Presence'],
  ['frequencyPenalty', 'Frequency'],
] as const;

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// The first parameter whose values tell every member of the group apart.
function parameterTags(settings: (ResearchModeConfiguration['parameters'] | undefined)[]): string[] | undefined {
  for (const [key, tag] of PARAMETER_TAGS) {
    const values = settings.map(parameters => parameters?.[key]);
    if (values.every(isFiniteNumber) && new Set(values).size === values.length) {
      return values.map(value => `${tag}: ${value}`);
    }
  }
  return undefined;
}

/**
 * The configuration a result ran with. Ids survive a model edit, so a configuration whose model no
 * longer matches the result's is stale and yields nothing; a result saved before results named
 * their model trusts the id.
 */
export function configForResult(
  configurations: readonly ResearchModeConfiguration[] | undefined,
  configurationId: string,
  model: string | undefined
): ResearchModeConfiguration | undefined {
  const config = configurations?.find(candidate => candidate.id === configurationId);
  return config && (!model || config.model === model) ? config : undefined;
}

/**
 * The settings a result ran with: its stored ones, else, for a result saved before they were stored
 * or one whose configuration set none, those of its configuration while the model still matches.
 */
export function parametersForResult(
  configurations: readonly ResearchModeConfiguration[] | undefined,
  result: Pick<ResearchModeResult, 'configurationId' | 'model' | 'parameters'>
): ResearchModeConfiguration['parameters'] | undefined {
  return result.parameters ?? configForResult(configurations, result.configurationId, result.model)?.parameters;
}

/**
 * Names each result by its model. Results carry their model and label since they were persisted
 * with them; older ones fall back to the client's current configuration of the same id.
 */
export function resolveResultNames(
  results: ResearchModeResult[],
  configurations: ResearchModeConfiguration[],
  displayName: (modelId: string) => string = modelId => modelId
): ResultName[] {
  const base = results.map((result, index) => {
    const config = configForResult(configurations, result.configurationId, result.model);
    const model = result.model || config?.model || undefined;
    const title = model ? displayName(model) || model : `Model ${index + 1}`;
    const label = (result.label || config?.label || '').trim();
    const distinctLabel = label && !sameText(label, title) && !(model && sameText(label, model)) ? label : undefined;
    const parameters = parametersForResult(configurations, result);
    return { config, model, parameters, title, label: distinctLabel };
  });

  const groups = new Map<string, number[]>();
  base.forEach((entry, index) => {
    const key = JSON.stringify([entry.title.toLowerCase(), entry.label?.toLowerCase() ?? '']);
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  const suffixes = new Map<number, string>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const tags = parameterTags(members.map(index => base[index].parameters));
    members.forEach((index, position) => suffixes.set(index, tags?.[position] ?? `#${position + 1}`));
  }

  return base.map(({ config, model, parameters, title, label }, index) => {
    const detail = [label, suffixes.get(index)].filter(Boolean).join(', ') || undefined;
    return { config, model, parameters, title, detail, name: detail ? `${title} (${detail})` : title };
  });
}

export function resultStatus(result: ResearchModeResult | undefined): ResultStatus {
  if (!result) return 'running';
  return result.success ? 'done' : 'stopped';
}

export const MIN_GRID_COLUMN_PX = 420;
export const GRID_GAP_PX = 16;

/**
 * Columns for the inline grid: as many as stay readable, using only counts that fill every row,
 * so 4 results are 4 across or 2x2 and never 3+1.
 */
export function gridColumnCount(resultCount: number, width: number): number {
  if (resultCount <= 1 || !Number.isFinite(width) || width <= 0) return 1;
  for (let columns = Math.min(resultCount, 4); columns >= 2; columns--) {
    if (resultCount % columns !== 0) continue;
    if (columns * MIN_GRID_COLUMN_PX + (columns - 1) * GRID_GAP_PX <= width) return columns;
  }
  return 1;
}

export function formatTokens(value: number | undefined): string | undefined {
  if (!isFiniteNumber(value) || value < 0) return undefined;
  return `${Math.round(value).toLocaleString()} tokens`;
}

export const finiteOrZero = (value: unknown): number => (isFiniteNumber(value) ? value : 0);

export const wrapIndex = (index: number, count: number): number => (count > 0 ? ((index % count) + count) % count : 0);

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    (target instanceof HTMLElement && target.isContentEditable) ||
    !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
  );
}

/** The key pressed, unless it belongs to a text field or carries Ctrl, Alt or Meta. */
export function plainKey(event: React.KeyboardEvent): string | undefined {
  if (event.ctrlKey || event.altKey || event.metaKey || isTypingTarget(event.target)) return undefined;
  return event.key;
}

// ResearchResultCard's root. The walk stops there because the tab strip, chip strip and column row
// scroll sideways too, and arrows on those switch results.
const RESULT_CARD_SELECTOR = '[data-config-id]';

/** Whether focus sits in a card's wide table or code block, which the arrows scroll instead. */
function inHorizontalScroller(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const card = target.closest(RESULT_CARD_SELECTOR);
  for (let node: Element | null = target; card && node && node !== card; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && /^(auto|scroll)$/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

export function arrowStep(event: React.KeyboardEvent): -1 | 1 | 0 {
  const key = plainKey(event);
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return 0;
  if (inHorizontalScroller(event.target)) return 0;
  return key === 'ArrowLeft' ? -1 : 1;
}

export interface ScrollGroup {
  attach: (id: string, node: HTMLElement | null) => void;
  scrolled: (id: string, source: HTMLElement, sync: boolean) => void;
}

/**
 * Links the vertical scroll of the panes attached to it. Each surface owns its own group, so panes
 * that are never on screen together (the inline grid and the full-screen view) never drive each other.
 */
export function createScrollGroup(): ScrollGroup {
  const nodes = new Map<string, HTMLElement>();
  // Panes whose next scroll event is the echo of a scroll this group applied.
  const echoes = new Set<HTMLElement>();
  return {
    attach(id, node) {
      if (node) nodes.set(id, node);
      else nodes.delete(id);
    },
    scrolled(id, source, sync) {
      if (echoes.delete(source) || !sync) return;
      nodes.forEach((node, otherId) => {
        if (otherId === id || node.scrollTop === source.scrollTop) return;
        const before = node.scrollTop;
        node.scrollTop = source.scrollTop;
        if (node.scrollTop !== before) echoes.add(node);
      });
    },
  };
}
