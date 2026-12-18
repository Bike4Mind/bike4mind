#!/usr/bin/env tsx

/**
 * Runs one manual status tick (probes, rollups, publish) on a personal stage, where no cron ticks.
 * Logic: ./statusTick.ts. Refuses on stages whose tick is scheduled.
 *
 * Usage (inside an SST shell so the Mongo URI and probe targets resolve):
 *   npx sst shell --stage <stage> pnpm status:tick
 */

import { connectDB } from '@bike4mind/database';
import { statusTickMode } from '@bike4mind/server-utils/status/config';
import { noopMetricSink } from '@bike4mind/server-utils/status/metrics';
import { runStatusTick } from '@bike4mind/server-utils/status/tick';
import mongoose from 'mongoose';
import { Resource } from 'sst';
import { Config } from '../utils/config';
import { runStatusTickScript } from './statusTick';

runStatusTickScript({
  tickMode: () => statusTickMode(),
  connect: async () => {
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), undefined, {
      autoIndex: false,
      autoCreate: false,
    });
  },
  disconnect: () => mongoose.disconnect(),
  runTick: input => runStatusTick(input, { metrics: noopMetricSink, notify: null }),
  log: line => console.log(line),
  error: line => console.error(line),
})
  .then(code => process.exit(code))
  .catch(error => {
    console.error('[status-tick] failed:', error);
    process.exit(1);
  });
