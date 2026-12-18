import { z } from 'zod';

export const ImageUsageCounter = z.discriminatedUnion('status', [
  z
    .object({ status: z.literal('reported'), value: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })
    .strict(),
  z.object({ status: z.literal('not_reported') }).strict(),
  z.object({ status: z.literal('invalid') }).strict(),
]);
const issues = [
  'usage_missing',
  'usage_invalid',
  'counter_invalid',
  'input_partition_mismatch',
  'output_partition_mismatch',
  'total_mismatch',
  'capture_invalid',
] as const;
export const ImageProviderUsage = z
  .object({
    version: z.literal(1),
    provider: z.literal('openai'),
    providerSource: z.literal('adapter'),
    endpointProvenance: z.enum(['native_openai', 'unverified']),
    api: z.literal('images'),
    method: z.enum(['generate', 'edit', 'variation', 'unknown']),
    attemptId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    requestedModel: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{1,128}$/)
      .optional(),
    modelSource: z.literal('request'),
    input: ImageUsageCounter,
    output: ImageUsageCounter,
    total: ImageUsageCounter,
    inputText: ImageUsageCounter,
    inputImage: ImageUsageCounter,
    outputText: ImageUsageCounter,
    outputImage: ImageUsageCounter,
    issues: z.array(z.enum(issues)).max(issues.length),
  })
  .strict();
export type IImageProviderUsage = z.infer<typeof ImageProviderUsage>;
export type ImageProviderUsageObserver = (usage: IImageProviderUsage) => void;
type Counter = z.infer<typeof ImageUsageCounter>;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export function observeImageProviderUsage(
  response: unknown,
  method: IImageProviderUsage['method'],
  attemptId: string,
  requestedModel?: string,
  endpointProvenance: IImageProviderUsage['endpointProvenance'] = 'unverified'
): IImageProviderUsage {
  const usage = object(object(response)?.usage);
  const found = new Set<IImageProviderUsage['issues'][number]>();
  if (!usage) found.add(object(response)?.usage === undefined ? 'usage_missing' : 'usage_invalid');
  const count = (value: unknown): Counter => {
    if (value === undefined) return { status: 'not_reported' };
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return { status: 'reported', value };
    found.add('counter_invalid');
    return { status: 'invalid' };
  };
  const input = count(usage?.input_tokens);
  const output = count(usage?.output_tokens);
  const total = count(usage?.total_tokens);
  const inputDetails = object(usage?.input_tokens_details);
  const outputDetails = object(usage?.output_tokens_details);
  const inputText = count(inputDetails?.text_tokens);
  const inputImage = count(inputDetails?.image_tokens);
  const outputText = count(outputDetails?.text_tokens);
  const outputImage = count(outputDetails?.image_tokens);
  if (
    (usage?.input_tokens_details !== undefined && !inputDetails) ||
    (usage?.output_tokens_details !== undefined && !outputDetails)
  )
    found.add('counter_invalid');
  const compare = (aggregate: Counter, a: Counter, b: Counter, issue: IImageProviderUsage['issues'][number]) => {
    if (
      aggregate.status === 'reported' &&
      a.status === 'reported' &&
      b.status === 'reported' &&
      aggregate.value !== a.value + b.value
    )
      found.add(issue);
  };
  compare(input, inputText, inputImage, 'input_partition_mismatch');
  compare(output, outputText, outputImage, 'output_partition_mismatch');
  compare(total, input, output, 'total_mismatch');
  return ImageProviderUsage.parse({
    version: 1,
    provider: 'openai',
    providerSource: 'adapter',
    endpointProvenance,
    api: 'images',
    method,
    attemptId,
    ...(requestedModel && /^[A-Za-z0-9._:-]{1,128}$/.test(requestedModel) ? { requestedModel } : {}),
    modelSource: 'request',
    input,
    output,
    total,
    inputText,
    inputImage,
    outputText,
    outputImage,
    issues: [...found],
  });
}

export function sanitizeImageProviderUsage(value: unknown): IImageProviderUsage {
  const parsed = ImageProviderUsage.safeParse(value);
  if (parsed.success) return parsed.data;
  return { ...observeImageProviderUsage(undefined, 'unknown', 'invalid-capture'), issues: ['capture_invalid'] };
}
