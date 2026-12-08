// The SDK's output worklet (platform/web/output.js, audioConcatProcessor) posts { type: 'process', finished }
// as it starts producing samples or runs out; the audio element's output latency comes on top.

interface ListenableOutput {
  addListener: (listener: (event: { data: unknown }) => void) => void;
}

function isListenableOutput(value: unknown): value is ListenableOutput {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<ListenableOutput>).addListener === 'function'
  );
}

/** Calls onChange(true) when the worklet starts producing samples and onChange(false) when it runs dry. */
export function watchPlayback(conversation: unknown, onChange: (playing: boolean) => void): boolean {
  const output = (conversation as { output?: unknown } | null)?.output;
  if (!isListenableOutput(output)) return false;
  output.addListener(({ data }) => {
    const message = data as { type?: unknown; finished?: unknown } | null;
    if (message?.type === 'process' && typeof message.finished === 'boolean') onChange(!message.finished);
  });
  return true;
}
