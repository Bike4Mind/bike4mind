import type { HostKeyOffer } from '@shared/hostConnection';
import { classifySshFailure, SSH_FAILURE_TITLE } from '@shared/sshFailure';
import { HostInstallError } from '../install/HostInstaller';
import type { HostProbe } from '../install/hostProbe';
import { capturedLine, type CapturedHostKey, type HostKeyCapture } from './hostKeyCapture';
import { HOST_KEY_MISMATCH_DETAIL, presentedAnotherKey } from './hostKeyInspector';

export type HostKeyReviewerOptions = {
  /** The ssh destination of a saved remote host's first route, or null for no such host. */
  destinationOf(hostId: string): string | null;
  capture: HostKeyCapture;
  probeWithKey(destination: string, key: CapturedHostKey, signal: AbortSignal): Promise<HostProbe>;
  recordHostKey(hostId: string, key: CapturedHostKey): Promise<void>;
  /** Connects the host again once its key is recorded (ConnectionManager.connect). */
  reconnect(hostId: string): void;
};

/** How long reading a key, or checking the machine presents it, may take, in ms. */
const STEP_TIMEOUT_MS = 60_000;

/**
 * The host key review of a saved host whose connection stopped at an unknown key (its `failed`
 * state is the pause): `review` reads the key the machine presents and keeps it, `trust` records
 * exactly that key, named by the fingerprint the user saw, once a probe that accepts that key
 * alone besides the known ones succeeds. Any other outcome records nothing. The same steps as an
 * add's (ManualHostAdder.confirmHostKey), for alias and typed hosts alike.
 */
export class HostKeyReviewer {
  private readonly shown = new Map<string, CapturedHostKey>();

  constructor(private readonly options: HostKeyReviewerOptions) {}

  async review(hostId: string): Promise<HostKeyOffer> {
    const destination = this.destination(hostId);
    const key = await this.options.capture.capture(destination, AbortSignal.timeout(STEP_TIMEOUT_MS));
    capturedLine(key);
    this.shown.set(hostId, key);
    const { host, port, keyType, fingerprint } = key;
    return { host, port, keyType, fingerprint };
  }

  async trust(hostId: string, fingerprint: string): Promise<void> {
    const key = this.shown.get(hostId);
    if (!key || key.fingerprint !== fingerprint) {
      throw new Error('That host key is no longer the one shown. Review it again.');
    }
    this.shown.delete(hostId);
    const destination = this.destination(hostId);
    try {
      await this.options.probeWithKey(destination, key, AbortSignal.timeout(STEP_TIMEOUT_MS));
    } catch (error) {
      if (presentedAnotherKey(error)) throw new Error(HOST_KEY_MISMATCH_DETAIL);
      // The key is still the one shown, so Trust can be tried again once the cause is fixed.
      if (!this.shown.has(hostId)) this.shown.set(hostId, key);
      if (error instanceof HostInstallError && error.failure.kind === 'sshFailed') {
        const reason = classifySshFailure(error.failure.stderrTail);
        throw new Error(`${SSH_FAILURE_TITLE[reason]}, so the key could not be checked and nothing was trusted.`);
      }
      throw error;
    }
    // A host removed during the probe gets no key: its removal has already forgotten its keys, and
    // a line recorded now would outlive it. Checked in the same tick the record is queued.
    this.destination(hostId);
    await this.options.recordHostKey(hostId, key);
    this.options.reconnect(hostId);
  }

  private destination(hostId: string): string {
    const destination = this.options.destinationOf(hostId);
    if (destination === null) throw new Error('This host was removed.');
    return destination;
  }
}
