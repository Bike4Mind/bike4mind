import { CONNECT_STALL_MS } from '@bike4mind/server-utils/voice/connectTimings';
import type { ConnectStep, ConnectTimings } from '@bike4mind/server-utils/voice/connectTimings';

// Times the steps of connecting a call. Most of them happen inside the provider's SDK, so the probe
// watches the browser APIs the SDK goes through. It only observes: every call is passed on
// unchanged, and the APIs are put back when the probe ends.

interface Probe {
  startedAt: number;
  timings: ConnectTimings;
  restore: Array<() => void>;
  requests: PerformanceEntry[];
  requestObserver: PerformanceObserver | null;
}

let active: Probe | null = null;

function markOn(probe: Probe, step: ConnectStep): void {
  if (active !== probe || probe.timings[step] !== undefined) return;
  probe.timings[step] = Math.round(performance.now() - probe.startedAt);
}

const MIC_STEPS: ReadonlyArray<readonly [ConnectStep, ConnectStep]> = [
  ['mic1Start', 'mic1Done'],
  ['mic2Start', 'mic2Done'],
  ['mic3Start', 'mic3Done'],
];

function watchMicrophone(probe: Probe): void {
  const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
  if (!devices?.getUserMedia) return;
  const native = devices.getUserMedia;
  const ownedByInstance = Object.hasOwn(devices, 'getUserMedia');
  let requests = 0;
  const watched: MediaDevices['getUserMedia'] = constraints => {
    const request = ++requests;
    const steps = MIC_STEPS[request - 1];
    if (steps) markOn(probe, steps[0]);
    const result = native.call(devices, constraints);
    result.then(
      () => {
        if (steps) markOn(probe, steps[1]);
      },
      () => {}
    );
    return result;
  };
  devices.getUserMedia = watched;
  probe.restore.push(() => {
    if (devices.getUserMedia !== watched) return;
    if (ownedByInstance) devices.getUserMedia = native;
    else Reflect.deleteProperty(devices, 'getUserMedia');
  });
}

function watchPeerConnections(probe: Probe): void {
  if (typeof RTCPeerConnection === 'undefined') return;
  const proto = RTCPeerConnection.prototype;
  const nativeCreateOffer = proto.createOffer;
  const nativeSetRemoteDescription = proto.setRemoteDescription;
  const watching = new WeakSet<RTCPeerConnection>();
  const watch = (connection: RTCPeerConnection) => {
    if (watching.has(connection)) return;
    watching.add(connection);
    connection.addEventListener('iceconnectionstatechange', () => {
      const state = connection.iceConnectionState;
      if (state === 'connected' || state === 'completed') markOn(probe, 'ice');
    });
    connection.addEventListener('connectionstatechange', () => {
      if (connection.connectionState === 'connected') markOn(probe, 'media');
    });
  };
  const createOffer = function (this: RTCPeerConnection, ...args: Parameters<typeof nativeCreateOffer>) {
    markOn(probe, 'offer');
    watch(this);
    return Reflect.apply(nativeCreateOffer, this, args);
  } as typeof nativeCreateOffer;
  const setRemoteDescription = function (
    this: RTCPeerConnection,
    ...args: Parameters<typeof nativeSetRemoteDescription>
  ) {
    markOn(probe, 'signal');
    watch(this);
    return Reflect.apply(nativeSetRemoteDescription, this, args);
  } as typeof nativeSetRemoteDescription;
  proto.createOffer = createOffer;
  proto.setRemoteDescription = setRemoteDescription;
  probe.restore.push(() => {
    if (proto.createOffer === createOffer) proto.createOffer = nativeCreateOffer;
    if (proto.setRemoteDescription === setRemoteDescription) proto.setRemoteDescription = nativeSetRemoteDescription;
  });
}

function watchFrames(probe: Probe): void {
  if (typeof requestAnimationFrame === 'undefined') return;
  let last = performance.now();
  let frame = 0;
  const step = () => {
    const now = performance.now();
    const gap = now - last;
    if (gap >= CONNECT_STALL_MS) {
      const { timings } = probe;
      timings.stalls = (timings.stalls ?? 0) + 1;
      timings.stallMs = Math.round((timings.stallMs ?? 0) + gap);
      if (gap > (timings.worstStallMs ?? 0)) {
        timings.worstStallMs = Math.round(gap);
        timings.worstStallAt = Math.round(last - probe.startedAt);
      }
    }
    last = now;
    frame = requestAnimationFrame(step);
  };
  // No frames come while the page is hidden; that wait is not a stall.
  const onVisibility = () => {
    last = performance.now();
  };
  document.addEventListener('visibilitychange', onVisibility);
  frame = requestAnimationFrame(step);
  probe.restore.push(() => {
    cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', onVisibility);
  });
}

// The browser's own list of request timings stops filling once it holds a few hundred entries,
// which a page that has been open a while easily does, so the probe collects them as they come.
function watchRequests(probe: Probe): void {
  if (typeof PerformanceObserver === 'undefined') return;
  try {
    const observer = new PerformanceObserver(list => probe.requests.push(...list.getEntries()));
    observer.observe({ type: 'resource' });
    probe.requestObserver = observer;
    probe.restore.push(() => observer.disconnect());
  } catch {
    // A browser without resource timing still gets the other steps.
  }
}

/** Starts timing a call's connect from now. Ends the probe of an earlier call, if one is running. */
export function beginConnectProbe(): void {
  endConnectProbe();
  const probe: Probe = {
    startedAt: performance.now(),
    timings: {},
    restore: [],
    requests: [],
    requestObserver: null,
  };
  active = probe;
  watchMicrophone(probe);
  watchPeerConnections(probe);
  watchFrames(probe);
  watchRequests(probe);
}

/** Records that `step` was reached now. Only the first time counts. */
export function markConnectStep(step: ConnectStep): void {
  if (active) markOn(active, step);
}

/** Records when the call's start request, the latest one to `urlPath`, left and was answered. */
export function markSessionRequest(urlPath: string): void {
  const probe = active;
  if (!probe) return;
  if (probe.requestObserver) probe.requests.push(...probe.requestObserver.takeRecords());
  const filed = typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('resource') : [];
  const request = ([...filed, ...probe.requests] as PerformanceResourceTiming[])
    .filter(entry => entry.name.includes(urlPath) && entry.startTime >= probe.startedAt)
    .sort((a, b) => a.startTime - b.startTime)
    .at(-1);
  if (!request) return;
  probe.timings.sessionSent = Math.round(request.startTime - probe.startedAt);
  if (request.responseEnd > 0) probe.timings.sessionReceived = Math.round(request.responseEnd - probe.startedAt);
}

/** Stops the probe and returns the steps it timed, in ms since it began; null when none is running. */
export function endConnectProbe(): ConnectTimings | null {
  const probe = active;
  if (!probe) return null;
  active = null;
  probe.restore.forEach(restore => restore());
  return probe.timings;
}
