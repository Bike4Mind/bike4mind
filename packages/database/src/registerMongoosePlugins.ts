import mongoose from 'mongoose';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';

// Global plugins apply when a model compiles, so every model file imports this module (enforced by
// registerMongoosePlugins.test.ts). deduplicate skips schemas that already apply the plugin themselves.
mongoose.plugin(mongooseLeanVirtuals, { deduplicate: true });
