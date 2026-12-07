import { vi } from 'vitest';
import { StatusErrorBoundary } from '../components/ErrorBoundary';
import { sharedStatusStore } from '../dataSource';
import { component, fakeSource, head, minutesAgo, summary } from './data';

function Boom(): never {
  throw new Error('render failed');
}

/** A boundary whose store already holds a summary last probed `probedMinutesAgo` minutes before NOW. */
export async function boundaryElement(probedMinutesAgo = 1) {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const fake = fakeSource({
    'summary.json': summary({
      probesAsOf: minutesAgo(probedMinutesAgo),
      components: [
        component({ state: 'partial_outage', baseState: 'partial_outage' }),
        component({ slug: 'files', name: 'File uploads', state: 'operational', baseState: 'operational' }),
      ],
      activeIncidents: [head()],
    }),
  });
  const { retain } = sharedStatusStore(fake.source);
  const release = retain();
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  return (
    <StatusErrorBoundary source={fake.source}>
      <Boom />
    </StatusErrorBoundary>
  );
}
