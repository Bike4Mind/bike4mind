import { describe, expect, it } from 'vitest';
import type { PublicIncidentDetail } from '@bike4mind/common/status';
import { incidentPreviewMetadata, type IncidentPreviewSource } from './incidentPreviewMetadata';

type Incident = PublicIncidentDetail['incident'];

const incident = (overrides: Partial<Incident> = {}): Incident => ({
  id: 'k3v9q2m7xa',
  kind: 'incident',
  title: 'Chat responses are slow',
  status: 'identified',
  impact: 'major',
  components: [{ slug: 'chat', impact: 'partial_outage' }],
  startedAt: '2026-11-23T19:10:00Z',
  resolvedAt: null,
  scheduledStartAt: null,
  scheduledEndAt: null,
  completedEarlyAt: null,
  updatedAt: '2026-11-23T19:30:00Z',
  updateCount: 2,
  updates: [
    {
      id: 'u_one',
      at: '2026-11-23T19:15:00Z',
      status: 'investigating',
      body: 'Looking.',
      edited: false,
      truncated: false,
    },
    {
      id: 'u_two',
      at: '2026-11-23T19:30:00Z',
      status: 'identified',
      body: 'A provider is\n\nthrottling us.',
      edited: false,
      truncated: false,
    },
  ],
  ...overrides,
});

const source = (overrides: Partial<IncidentPreviewSource> = {}): IncidentPreviewSource => ({
  incident: incident(),
  page: { title: 'Example Status', appUrl: 'https://app.example.com/' },
  componentNames: new Map([['chat', 'Chat and AI responses']]),
  ...overrides,
});

describe('incidentPreviewMetadata', () => {
  it('titles the preview with the incident and describes its state and latest update', () => {
    const meta = incidentPreviewMetadata(source());
    const description = 'Identified. Major impact. Affected: Chat and AI responses. A provider is throttling us.';
    expect(meta.description).toBe(description);
    expect(meta.openGraph).toEqual({
      type: 'article',
      title: 'Chat responses are slow',
      description,
      siteName: 'Example Status',
      url: 'https://app.example.com/status/incidents/k3v9q2m7xa',
    });
    expect(meta.twitter).toEqual({ card: 'summary', title: 'Chat responses are slow', description });
    expect(meta.alternates).toEqual({ canonical: 'https://app.example.com/status/incidents/k3v9q2m7xa' });
  });

  it('sets no title, so client-side navigation between incidents keeps its own', () => {
    expect(incidentPreviewMetadata(source())).not.toHaveProperty('title');
  });

  it('leaves impact out for maintenance and skips components with no public name', () => {
    const meta = incidentPreviewMetadata(
      source({
        incident: incident({
          kind: 'maintenance',
          status: 'scheduled',
          impact: 'minor',
          components: [{ slug: 'gone', impact: 'under_maintenance' }],
          updates: [],
        }),
      })
    );
    expect(meta.description).toBe('Scheduled.');
  });

  it('caps the description length', () => {
    const meta = incidentPreviewMetadata(
      source({
        incident: incident({
          updates: [
            {
              id: 'u_one',
              at: '2026-11-23T19:15:00Z',
              status: 'identified',
              body: 'x'.repeat(500),
              edited: false,
              truncated: false,
            },
          ],
        }),
      })
    );
    expect(meta.description).toHaveLength(200);
    expect(meta.description?.endsWith('...')).toBe(true);
  });

  it('omits the url and canonical when the app URL is not http(s)', () => {
    const meta = incidentPreviewMetadata(source({ page: { title: 'Example Status', appUrl: 'javascript:alert(1)' } }));
    expect(meta.openGraph).not.toHaveProperty('url');
    expect(meta).not.toHaveProperty('alternates');
  });
});
