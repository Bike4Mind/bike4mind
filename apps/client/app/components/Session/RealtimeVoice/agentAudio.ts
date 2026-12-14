// iOS ignores an audio element's volume, which is all the SDK's setVolume changes, so the agent's
// audio elements (the SDK's web audio adapter appends them to <body>) are muted as well.
let lateAudioObserver: MutationObserver | null = null;

function muteAgentAudio(node: Node, muted: boolean): void {
  if (node instanceof HTMLAudioElement && node.srcObject) node.muted = muted;
}

/** Stops muting agent audio elements that are attached from now on. */
export function stopMutingLateAgentAudio(): void {
  lateAudioObserver?.disconnect();
  lateAudioObserver = null;
}

/** Sets `muted` on the agent's audio elements; while muted, ones attached later come in muted too. */
export function muteAgentAudioElements(muted: boolean): void {
  stopMutingLateAgentAudio();
  if (typeof document === 'undefined') return;
  document.body.childNodes.forEach(node => muteAgentAudio(node, muted));
  if (!muted) return;
  // A track attached later, on a reconnect, would come in unmuted.
  lateAudioObserver = new MutationObserver(records =>
    records.forEach(record => record.addedNodes.forEach(node => muteAgentAudio(node, true)))
  );
  lateAudioObserver.observe(document.body, { childList: true });
}
