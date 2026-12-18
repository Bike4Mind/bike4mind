/**
 * Reads what an incident permalink's link preview needs, from the same stored public projection that
 * GET /api/status/<file> serves (pages/api/status/[file].ts). Returns null wherever that route would
 * answer 404: a malformed id, a configured status site, the page switched off, or no such incident.
 */
import { PUBLIC_INCIDENT_ID_PATTERN, parsePublicFile } from '@bike4mind/common/status';
import { connectDB } from '@bike4mind/database/connect';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { StatusSnapshot } from '@bike4mind/database/models/infra/ops/StatusSnapshotModel';
import { Logger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { statusSiteConfigured } from '@bike4mind/server-utils/status/config';
import { Config } from '@bike4mind/server-utils/utils/config';
import type { IncidentPreviewSource } from './incidentPreviewMetadata';

const logger = new Logger({ metadata: { service: 'statusIncidentPreview' } });

// The page render waits on this, so a slow database costs the preview, not the page.
const READ_DEADLINE_MS = 2_500;

async function storedBody(key: string): Promise<string | null> {
  const doc = await StatusSnapshot.findOne({ key }).select('body').lean<{ body: string } | null>();
  return doc?.body ?? null;
}

async function read(id: string): Promise<IncidentPreviewSource | null> {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE));
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['statusPagePublicEnabled'], skipCache: true }
  );
  if (getSettingsValue('statusPagePublicEnabled', settings, false) !== true) return null;

  const [incidentBody, summaryBody] = await Promise.all([
    storedBody(`incidents/${id}.json`),
    storedBody('summary.json'),
  ]);
  if (!incidentBody || !summaryBody) return null;
  const detail = parsePublicFile('incident', JSON.parse(incidentBody), 'lenient');
  const summary = parsePublicFile('summary', JSON.parse(summaryBody), 'lenient');
  if (!detail.ok || !summary.ok) return null;

  const componentNames = new Map(
    summary.data.components.flatMap(row => [row, ...row.children]).map(row => [row.slug, row.name] as const)
  );
  return { incident: detail.data.incident, page: summary.data.page, componentNames };
}

export async function readIncidentPreview(id: string): Promise<IncidentPreviewSource | null> {
  if (!PUBLIC_INCIDENT_ID_PATTERN.test(id) || statusSiteConfigured()) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('deadline')), READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([read(id), deadline]);
  } catch (error) {
    logger.warn('status incident preview read failed', { errorClass: error instanceof Error ? error.name : 'unknown' });
    return null;
  } finally {
    clearTimeout(timer);
  }
}
