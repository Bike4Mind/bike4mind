export const PRODUCTION_TEMPLATE_IDS = ['app-launch', 'paper-collage', 'cinematic', 'bold-type'] as const;
export type ProductionTemplateId = (typeof PRODUCTION_TEMPLATE_IDS)[number];

/** What the look pickers show; how each look is drawn is in src/main/chat/productions/looks. */
export const PRODUCTION_TEMPLATE_INFO: Record<
  ProductionTemplateId,
  { name: string; description: string; durationMs: number }
> = {
  'paper-collage': {
    name: 'Paper collage',
    description: 'Torn paper, tape and cut-out prints stuck down by hand on a warm desk.',
    durationMs: 18_000,
  },
  'app-launch': {
    name: 'Spotlight',
    description: 'Dark stage, big type and your pictures lit from above.',
    durationMs: 18_000,
  },
  cinematic: {
    name: 'Cinematic',
    description: 'A film trailer: warm light in the dark, slow camera moves and wide, quiet titles.',
    durationMs: 19_000,
  },
  'bold-type': {
    name: 'Bold type',
    description: 'Huge heavy capitals slam across flat blocks of bright colour.',
    durationMs: 19_650,
  },
};
