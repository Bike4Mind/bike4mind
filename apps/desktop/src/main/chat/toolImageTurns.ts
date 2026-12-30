import type { CompletionMessage } from './completions';

/**
 * Which tool image turns stay on the wire as pixels.
 *
 * Replacing an old image turn changes an already-sent message, so the provider re-writes everything
 * after it to the prompt cache at 1.25x input instead of reading it at 0.1x. Images are therefore
 * dropped the way contextPruning drops stale text: nothing moves until a maximum is passed, then
 * the oldest go in one batch down to the keep mark, and stay gone (`ChatSentImages.cleared`).
 */
export interface ToolImagePolicy {
  maxTurns: number;
  keepTurns: number;
  maxImages: number;
  keepImages: number;
  /** Base64 characters. */
  maxChars: number;
  keepChars: number;
}

/**
 * For a model whose prompt cache this app marks. The completions route refuses a body over 25 MB,
 * so the maximum leaves about 5 MB for text. The image count bounds context: one image is up to
 * about 3K tokens.
 */
export const BATCHED_IMAGES: ToolImagePolicy = {
  maxTurns: Number.POSITIVE_INFINITY,
  keepTurns: Number.POSITIVE_INFINITY,
  maxImages: 24,
  keepImages: 8,
  maxChars: 20 * 1024 * 1024,
  keepChars: 7 * 1024 * 1024,
};

/** Every other model: only the latest two image turns, each resent until the turn ends. */
export const LATEST_IMAGES: ToolImagePolicy = {
  maxTurns: 2,
  keepTurns: 2,
  maxImages: Number.POSITIVE_INFINITY,
  keepImages: Number.POSITIVE_INFINITY,
  maxChars: Number.POSITIVE_INFINITY,
  keepChars: Number.POSITIVE_INFINITY,
};

const DROPPED_IMAGE = {
  type: 'text',
  text: '[An earlier image was here. Capture or read it again if you need to see it.]',
};

/**
 * The user turn that shows a round's tool images, or its placeholder when `images` is null. A turn
 * of its own, not blocks beside the tool results: the OpenAI conversion keeps only the tool_result
 * blocks of such a turn and would drop the image silently.
 */
export function toolImageTurn(
  label: string,
  images: readonly { mediaType: string; data: string }[] | null
): CompletionMessage {
  return {
    role: 'user',
    content: images
      ? [
          { type: 'text', text: label },
          ...images.map(image => ({
            type: 'image',
            source: { type: 'base64', media_type: image.mediaType, data: image.data },
          })),
        ]
      : [DROPPED_IMAGE],
    continuesTurn: true,
  };
}

/**
 * Drop the oldest tool images when the wire passes a maximum of `policy`, in place. Keep the
 * newest image turn if it fits alongside attachments. Returns the ids of the calls whose image turns were dropped.
 */
export function dropOldImages(wire: CompletionMessage[], policy: ToolImagePolicy): Set<string> {
  const turns: { index: number; images: number; chars: number }[] = [];
  const fixed = { images: 0, chars: 0 };
  wire.forEach((message, index) => {
    const sizes = imageSizes(message);
    if (sizes.length === 0) return;
    const chars = sizes.reduce((sum, size) => sum + size, 0);
    if (message.continuesTurn) {
      turns.push({ index, images: sizes.length, chars });
    } else {
      fixed.images += sizes.length;
      fixed.chars += chars;
    }
  });

  const images = fixed.images + turns.reduce((sum, turn) => sum + turn.images, 0);
  const chars = fixed.chars + turns.reduce((sum, turn) => sum + turn.chars, 0);
  const dropped = new Set<string>();
  if (turns.length <= policy.maxTurns && images <= policy.maxImages && chars <= policy.maxChars) return dropped;

  // Attached images cannot be dropped, so they shrink the room the kept ones may fill.
  const keepImages = Math.min(policy.keepImages, (policy.maxImages - fixed.images) / 2);
  const keepChars = Math.min(policy.keepChars, (policy.maxChars - fixed.chars) / 2);
  let kept = 0;
  let keptImages = 0;
  let keptChars = 0;
  for (const turn of [...turns].reverse()) {
    keptImages += turn.images;
    keptChars += turn.chars;
    const roomImages = kept === 0 ? policy.maxImages - fixed.images : keepImages;
    const roomChars = kept === 0 ? policy.maxChars - fixed.chars : keepChars;
    if (kept >= policy.keepTurns || keptImages > roomImages || keptChars > roomChars) break;
    kept++;
  }

  for (const { index } of turns.slice(0, turns.length - kept)) {
    const message = wire[index];
    // Text after the label is an app note that joined this turn, and still has to be read.
    const notes = (message.content as unknown[]).slice(1).filter(block => typeOf(block) !== 'image');
    wire[index] = { ...message, content: [DROPPED_IMAGE, ...notes] };
    for (const id of resultIds(wire[index - 1])) dropped.add(id);
  }
  return dropped;
}

function typeOf(block: unknown): unknown {
  return (block as { type?: unknown } | null)?.type;
}

function imageSizes(message: CompletionMessage): number[] {
  if (message.role !== 'user' || !Array.isArray(message.content)) return [];
  return message.content.flatMap(block =>
    typeOf(block) === 'image' ? [(block as { source?: { data?: string } }).source?.data?.length ?? 0] : []
  );
}

function resultIds(message: CompletionMessage | undefined): string[] {
  if (!Array.isArray(message?.content)) return [];
  return message.content.flatMap(block => {
    const id = typeOf(block) === 'tool_result' ? (block as { tool_use_id?: unknown }).tool_use_id : undefined;
    return typeof id === 'string' ? [id] : [];
  });
}
