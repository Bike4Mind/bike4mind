// A leaf module: infra/statusProbeAccess.ts imports it, so it must not pull in the AWS SDK.

/** The files probe lists only this prefix, and the tick's grant is limited to it. Nothing is written under it. */
export const FILES_PROBE_PREFIX = 'status-probe/';

export const STATUS_FILES_BUCKET_ENV = 'STATUS_FILES_BUCKET';
export const STATUS_AGENT_QUEUE_URL_ENV = 'STATUS_AGENT_QUEUE_URL';
/** Comma-separated alarm names. */
export const STATUS_REALTIME_ALARMS_ENV = 'STATUS_REALTIME_ALARM_NAMES';
