/**
 * Lightweight registry of contextual mini-help strings used by
 * `FieldTooltip` across the app. Keep entries short - one or two
 * sentences. For deeper documentation, link out via `ContextHelpButton`.
 */
export const FIELD_TOOLTIPS = {
  dataLake:
    'A Data Lake is a curated knowledge base the AI grounds its answers in (RAG). It gives you better, sourced answers without having to recall the exact document.',
  credits: 'AI operations consume credits. Your balance updates after each request.',
  burnRate:
    'Average credits consumed per day over your recent activity. Use this to estimate how long your balance will last.',
  temperature: 'Controls randomness: lower values are more deterministic, higher values are more creative.',
  fixedTemperature: 'This model only supports temperature 1.0.',
  defaultSampling:
    "This model uses its default sampling, so temperature doesn't apply. Your setting is kept for models that use it.",
  defaultSamplingWithTopP:
    "This model uses its default sampling, so temperature and Top P don't apply. Your settings are kept for models that use them.",
  maxTokensOutput:
    'Maximum tokens the model can generate in a single response. Higher values allow longer answers but cost more credits.',
  responseHistory: 'How many recent messages from this conversation are sent back to the model as context.',
  spokenWords: 'Approximate length the model targets for voice replies, in spoken words.',
  reasoningEffort: 'How much reasoning the model does before answering. Lower is faster, higher is more thorough.',
  modelPicker:
    'Pick which AI model handles this request. Different models have different speeds, costs, and capabilities.',
  researchMode:
    'Enables multi-step research with source citations. Sends your prompt to several model configurations in parallel — uses more credits.',
  imageModelTemperature:
    'Controls how loosely the image model interprets your prompt. Higher values yield more varied results.',
  imageSize:
    'Output resolution. Larger sizes capture more detail but cost more credits and take longer. Available sizes depend on the model.',
  imageQuality:
    'How much rendering effort to spend. Higher quality means more detail and higher cost. Tiers depend on the model (e.g. low / medium / high, or standard / hd).',
  aspectRatio:
    'The shape of the image: 16:9 is wide/landscape, 3:4 is tall/portrait, 1:1 is square. Supported on some models only.',
  imageSeed:
    'A number that makes a result reproducible: the same seed with the same prompt and settings regenerates the same image. Leave empty for a random result each time.',
  imageOutputFormat: 'The file format of the generated image: PNG is lossless, JPEG is smaller.',
  safetyTolerance:
    'How permissive content moderation is (Flux only). Lower is stricter, higher is more permissive (hard-capped).',
  promptEnhancement:
    'The provider rewrites and expands your prompt before generating, often adding detail. Turn off to use your prompt exactly as written.',
  // Appended to the tooltip of a control the selected model ignores, rather than hiding the control:
  // see `inertImageSettings.ts`.
  unsupportedByGeminiImage: 'Gemini image models do not accept this setting, so it has no effect on the result.',
  unsupportedByFlux3Image: 'FLUX 3 Image does not accept this setting, so it has no effect on the result.',
  aspectRatioUnsupportedByFluxPro:
    'This model sizes images from Image Size (width and height), so this has no effect on the result.',
} as const;

export type FieldTooltipKey = keyof typeof FIELD_TOOLTIPS;
